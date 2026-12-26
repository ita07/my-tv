//! The file a TV gets while casting a film or an episode. When the provider's connection closes, breaks or goes
//! silent part way, the rest is asked for from the byte where it stopped, and the TV's answer carries on as if nothing
//! had happened.
use crate::castlive::{span, CastStream};
use crate::proxy;
use crate::resp::Resp;
use crate::store::lock;
use crate::util::{self, OpenOpts, Upstream};
use axum::body::Body;
use bytes::Bytes;
use futures_util::{Stream, StreamExt};
use std::io;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

/// A provider that sends nothing for this long is asked again.
const SILENT: Duration = Duration::from_secs(8);
/// A connection that brought less than this counts against the provider, as does an attempt that fails ...
const LITTLE: u64 = 256 * 1024;
/// ... and this many in a row end the TV's answer.
const TRIES: u32 = 5;

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

/// Which part of the file an answer of the provider carries.
#[derive(Clone, Copy)]
struct Part {
    /// Position in the file of its first byte.
    first: u64,
    /// Position after its last byte, if the provider said how long it is.
    end: Option<u64>,
    /// Size of the whole file, if known.
    size: Option<u64>,
}

/// First byte, last byte and size of the whole file, from a `Content-Range` such as "bytes 5-9/10".
fn content_range(value: &str) -> Option<(u64, u64, u64)> {
    let (range, size) = value.trim().strip_prefix("bytes ")?.split_once('/')?;
    let (first, last) = range.split_once('-')?;
    Some((first.trim().parse().ok()?, last.trim().parse().ok()?, size.trim().parse().ok()?))
}

/// `None` when the answer does not say where in the file it starts.
fn part_of(up: &Upstream) -> Option<Part> {
    if up.status() == 206 {
        let (first, last, size) = up.header("content-range").and_then(content_range)?;
        return Some(Part { first, end: Some(last + 1), size: Some(size) });
    }
    let length = up.header("content-length").and_then(|v| v.trim().parse().ok());
    Some(Part { first: 0, end: length, size: length })
}

/// One TV request, fed from one provider connection after another.
struct Feed {
    cast: CastStream,
    id: u64,
    up: Option<Pin<Box<dyn Stream<Item = io::Result<Bytes>> + Send>>>,
    /// What the TV was promised.
    part: Part,
    /// Bytes given to the TV.
    sent: u64,
    /// Bytes over the current provider connection, and when it started.
    got: u64,
    since: Instant,
    /// When the TV's request started.
    started: Instant,
    /// Connections that brought next to nothing, in a row.
    poor: u32,
    /// The end has been dealt with.
    over: bool,
}

impl Drop for Feed {
    fn drop(&mut self) {
        lock(&self.cast.readers).retain(|&r| r != self.id);
        if !self.over && !self.cast.cancel.is_cancelled() {
            // The TV may hang up as soon as it has the last byte.
            let what = if self.complete() { "the TV has all it asked for" } else { "the TV closed the connection" };
            self.cast.note(&format!("{what} after {}", span(self.started.elapsed(), self.sent)));
        }
    }
}

impl Feed {
    /// Where in the file the next byte for the TV comes from.
    fn at(&self) -> u64 {
        self.part.first + self.sent
    }

    fn complete(&self) -> bool {
        self.part.end.is_some_and(|end| self.at() >= end)
    }

    /// "at 45% of the file", if the size is known.
    fn place(&self) -> String {
        match self.part.size {
            Some(size) if size > 0 => format!(" at {}% of the file", self.at() * 100 / size),
            _ => String::new(),
        }
    }

    fn attach(&mut self, up: Upstream) {
        self.up = Some(Box::pin(up.into_stream()));
        self.since = Instant::now();
        self.got = 0;
    }

    /// Ends the TV's answer short, so that it cannot take what it has for the whole file.
    fn cut_off(&mut self, why: &str) -> Option<io::Result<Bytes>> {
        self.over = true;
        if !why.is_empty() {
            self.cast.note(&format!("{why}{}", self.place()));
        }
        Some(Err(io::Error::other("the rest of the file is not coming")))
    }

    /// The next piece for the TV; `None` ends its answer.
    async fn next(&mut self) -> Option<io::Result<Bytes>> {
        let cancel = self.cast.cancel.clone();
        while !self.over {
            if self.complete() {
                break;
            }
            let Some(up) = self.up.as_mut() else {
                if self.poor >= TRIES {
                    return self.cut_off("gave up: the provider keeps dropping the file");
                }
                // A provider that allows one connection would make two of them push each other out for ever.
                if lock(&self.cast.readers).last() != Some(&self.id) {
                    return self.cut_off("left to a newer connection from the TV");
                }
                let can_continue = tokio::select! {
                    () = cancel.cancelled() => return self.cut_off(""),
                    ok = self.reopen() => ok,
                };
                if !can_continue {
                    return self.cut_off("the provider cannot continue from the middle of the file");
                }
                continue;
            };
            let next = tokio::select! {
                () = cancel.cancelled() => return self.cut_off(""),
                n = tokio::time::timeout(SILENT, up.next()) => n,
            };
            let why = match next {
                Ok(Some(Ok(mut chunk))) => {
                    if let Some(end) = self.part.end {
                        chunk.truncate((end - self.at()).min(chunk.len() as u64) as usize);
                    }
                    if chunk.is_empty() {
                        continue;
                    }
                    self.got += chunk.len() as u64;
                    self.sent += chunk.len() as u64;
                    return Some(Ok(chunk));
                }
                Ok(Some(Err(_))) => "the provider connection broke".to_string(),
                // With no length given, a clean close is the only end a file has.
                Ok(None) if self.part.end.is_none() => break,
                Ok(None) => "the provider closed the connection".to_string(),
                Err(_) => format!("no data from the provider for {} s", SILENT.as_secs()),
            };
            self.up = None;
            self.poor = if self.got < LITTLE { self.poor + 1 } else { 0 };
            self.cast.note(&format!("{why} after {}{}", span(self.since.elapsed(), self.got), self.place()));
        }
        if !self.over {
            self.over = true;
            self.cast.note(&format!("the TV has all it asked for after {}", span(self.started.elapsed(), self.sent)));
        }
        None
    }

    /// Asks the provider for the rest. `false` when what it offers cannot be joined on.
    async fn reopen(&mut self) -> bool {
        // Almost at once after a good run; slower and slower while the provider keeps failing.
        let wait = if self.poor == 0 { 300 } else { u64::from(self.poor) * 1000 };
        tokio::time::sleep(Duration::from_millis(wait.min(5000))).await;
        let at = self.at();
        let last = self.part.end.map(|end| (end - 1).to_string()).unwrap_or_default();
        let opts = OpenOpts::new().timeout_ms(10_000).header("range", format!("bytes={at}-{last}"));
        let failed = match util::open(&self.cast.url, &opts).await {
            Ok(up) if up.status() < 400 => {
                // It has to be the same file from exactly where it stopped: anything else would garble the film.
                let joins = part_of(&up).is_some_and(|p| p.first == at && (self.part.size.is_none() || p.size == self.part.size));
                if joins {
                    self.cast.note("reconnected");
                    self.attach(up);
                }
                return joins;
            }
            Ok(up) => format!("reconnect failed: the provider answered HTTP {}", up.status()),
            Err(_) => "reconnect failed: the provider could not be reached".to_string(),
        };
        self.poor += 1;
        self.cast.note(&failed);
        true
    }
}

/// Answers a TV's request for a film or an episode. `range` is the TV's own `Range` header.
pub async fn serve(cast: CastStream, range: Option<&str>, token: &str) -> Resp {
    let mut opts = OpenOpts::new().timeout_ms(25_000);
    if let Some(r) = range {
        opts = opts.header("range", r);
    }
    let (up, part) = match util::open(&cast.url, &opts).await {
        Ok(up) if up.status() < 400 && !proxy::is_playlist(&up) => match part_of(&up) {
            Some(part) => (up, part),
            None => return proxy::answer(Ok(up), token).await,
        },
        // A playlist has no long connection to keep up, and errors are answered as for any other stream.
        other => {
            match &other {
                Ok(up) if up.status() >= 400 => cast.note(&format!("the provider answered HTTP {}", up.status())),
                Ok(_) => {}
                Err(_) => cast.note("the provider could not be reached"),
            }
            return proxy::answer(other, token).await;
        }
    };

    let mut r = proxy::head_of(&up);
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    lock(&cast.readers).push(id);
    let now = Instant::now();
    let mut feed = Feed { cast, id, up: None, part, sent: 0, got: 0, since: now, started: now, poor: 0, over: false };
    feed.cast.note(&format!("TV connected, asking from {}%", part.size.filter(|s| *s > 0).map_or(0, |s| part.first * 100 / s)));
    feed.attach(up);

    let body = futures_util::stream::unfold(feed, |mut f| async move { f.next().await.map(|piece| (piece, f)) });
    *r.body_mut() = Body::from_stream(body);
    r
}
