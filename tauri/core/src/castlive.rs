//! The live stream a TV gets while casting. A provider closes, breaks or stalls its long connections now and then;
//! passed straight on, that ends the cast. Here the TV's answer stays open while the provider is asked again.
use crate::castlog::CastLog;
use crate::proxy;
use crate::resp::{self, Resp};
use crate::store::lock;
use crate::util::{self, OpenOpts, Upstream};
use axum::body::Body;
use axum::http::Response;
use bytes::Bytes;
use futures_util::{Stream, StreamExt};
use std::io;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

/// A provider that sends nothing for this long is asked again.
const SILENT: Duration = Duration::from_secs(8);
/// A connection shorter than this counts against the provider, as does an attempt that fails ...
const SHORT: Duration = Duration::from_secs(10);
/// ... and this many in a row end the cast.
const TRIES: u32 = 5;
/// Size of one MPEG-TS packet.
const PACKET: usize = 188;

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

/// What one cast sends to a TV, as the TV's connections for it need it.
#[derive(Clone)]
pub struct CastStream {
    pub url: String,
    pub tv: String,
    pub title: String,
    pub log: Arc<CastLog>,
    /// Cancelled when the cast is stopped or replaced from My TV.
    pub cancel: CancellationToken,
    /// The TV's open connections for this cast, newest last.
    pub readers: Arc<Mutex<Vec<u64>>>,
}

impl CastStream {
    pub fn note(&self, what: &str) {
        self.log.line(&self.tv, &self.title, what);
    }
}

/// Passes MPEG-TS on in whole packets, so that the next connection's data joins cleanly where the last one broke
/// off. Anything else (an MP3 radio station, say) goes through as it comes.
enum Packets {
    /// The start of a connection: still looking for the packet boundary.
    Looking(Vec<u8>),
    /// MPEG-TS; holds the packet that is not complete yet.
    Ts(Vec<u8>),
    Other,
}

/// Takes all complete packets off the front of `buf`.
fn complete(buf: &mut Vec<u8>) -> Bytes {
    let n = buf.len() - buf.len() % PACKET;
    Bytes::from(buf.drain(..n).collect::<Vec<u8>>())
}

impl Packets {
    fn push(&mut self, chunk: Bytes) -> Bytes {
        match self {
            Packets::Other => chunk,
            Packets::Ts(rest) => {
                rest.extend_from_slice(&chunk);
                complete(rest)
            }
            Packets::Looking(head) => {
                head.extend_from_slice(&chunk);
                if head.len() < 4 * PACKET {
                    return Bytes::new();
                }
                let mut head = std::mem::take(head);
                // Three sync bytes one packet apart mark the boundary.
                match (0..PACKET).find(|&i| (0..3).all(|k| head[i + k * PACKET] == 0x47)) {
                    Some(i) => {
                        head.drain(..i);
                        let out = complete(&mut head);
                        *self = Packets::Ts(head);
                        out
                    }
                    None => {
                        *self = Packets::Other;
                        Bytes::from(head)
                    }
                }
            }
        }
    }
}

/// "6m 41s (210.3 MB)"
pub(crate) fn span(time: Duration, bytes: u64) -> String {
    let s = time.as_secs();
    format!("{}m {:02}s ({:.1} MB)", s / 60, s % 60, bytes as f64 / 1_048_576.0)
}

/// One TV connection, fed from one provider connection after another.
struct Feed {
    live: CastStream,
    id: u64,
    up: Option<Pin<Box<dyn Stream<Item = io::Result<Bytes>> + Send>>>,
    packets: Packets,
    /// This provider connection: when it started and how much came over it.
    since: Instant,
    got: u64,
    /// The same for the TV's connection as a whole.
    started: Instant,
    total: u64,
    /// Short connections and failed attempts in a row.
    short: u32,
    /// The end has been dealt with.
    over: bool,
}

impl Drop for Feed {
    fn drop(&mut self) {
        lock(&self.live.readers).retain(|&r| r != self.id);
        if !self.over && !self.live.cancel.is_cancelled() {
            self.live.note(&format!("the TV closed the connection after {}", span(self.started.elapsed(), self.total)));
        }
    }
}

impl Feed {
    fn attach(&mut self, up: Upstream) {
        self.up = Some(Box::pin(up.into_stream()));
        self.packets = Packets::Looking(Vec::new());
        self.since = Instant::now();
        self.got = 0;
    }

    /// The next piece for the TV; `None` ends its answer.
    async fn next(&mut self) -> Option<io::Result<Bytes>> {
        let cancel = self.live.cancel.clone();
        while !self.over {
            let Some(up) = self.up.as_mut() else {
                if self.short >= TRIES {
                    self.over = true;
                    self.live.note("gave up: the provider keeps dropping the stream");
                    return Some(Err(io::Error::other("the provider keeps dropping the stream")));
                }
                // A provider that allows one connection would make two of them push each other out for ever.
                if lock(&self.live.readers).last() != Some(&self.id) {
                    self.over = true;
                    self.live.note("left to a newer connection from the TV");
                    return None;
                }
                tokio::select! {
                    () = cancel.cancelled() => return None,
                    () = self.reopen() => continue,
                }
            };
            let next = tokio::select! {
                () = cancel.cancelled() => return None,
                n = tokio::time::timeout(SILENT, up.next()) => n,
            };
            let why = match next {
                Ok(Some(Ok(chunk))) => {
                    let out = self.packets.push(chunk);
                    if out.is_empty() {
                        continue;
                    }
                    self.got += out.len() as u64;
                    self.total += out.len() as u64;
                    return Some(Ok(out));
                }
                Ok(Some(Err(_))) => "the provider connection broke".to_string(),
                Ok(None) => "the provider closed the connection".to_string(),
                Err(_) => format!("no data from the provider for {} s", SILENT.as_secs()),
            };
            self.up = None;
            self.short = if self.since.elapsed() < SHORT { self.short + 1 } else { 0 };
            self.live.note(&format!("{why} after {}", span(self.since.elapsed(), self.got)));
        }
        None
    }

    async fn reopen(&mut self) {
        // Almost at once after a long run; slower and slower while the provider keeps failing.
        let wait = if self.short == 0 { 300 } else { u64::from(self.short) * 1000 };
        tokio::time::sleep(Duration::from_millis(wait.min(5000))).await;
        let failed = match util::open(&self.live.url, &OpenOpts::new().timeout_ms(10_000)).await {
            Ok(up) if up.status() < 400 => {
                self.live.note("reconnected");
                self.attach(up);
                return;
            }
            Ok(up) => format!("reconnect failed: the provider answered HTTP {}", up.status()),
            Err(_) => "reconnect failed: the provider could not be reached".to_string(),
        };
        self.short += 1;
        self.live.note(&failed);
    }
}

/// Answers a TV's request for a live channel.
pub async fn serve(live: CastStream, token: &str) -> Resp {
    let up = match util::open(&live.url, &OpenOpts::new().timeout_ms(25_000)).await {
        Ok(up) if up.status() < 400 && !proxy::is_playlist(&up) => up,
        // An HLS playlist has no long connection to keep up, and errors are answered as for any other stream.
        other => {
            match &other {
                Ok(up) if up.status() >= 400 => live.note(&format!("the provider answered HTTP {}", up.status())),
                Ok(_) => {}
                Err(_) => live.note("the provider could not be reached"),
            }
            return proxy::answer(other, token).await;
        }
    };

    let content_type = up.header("content-type").unwrap_or("video/mp2t").to_string();
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    lock(&live.readers).push(id);
    live.note("TV connected");
    let now = Instant::now();
    let packets = Packets::Looking(Vec::new());
    let mut feed = Feed { live, id, up: None, packets, since: now, got: 0, started: now, total: 0, short: 0, over: false };
    feed.attach(up);

    // No length: a live stream has no end of its own.
    let body = futures_util::stream::unfold(feed, |mut f| async move { f.next().await.map(|piece| (piece, f)) });
    let mut r = Response::new(Body::from_stream(body));
    resp::set(&mut r, "content-type", &content_type);
    resp::set(&mut r, "cache-control", "no-store");
    r
}
