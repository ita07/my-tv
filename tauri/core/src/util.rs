//! HTTP helpers for talking to providers: redirects, optional gzip,
//! friendly error texts, the per-host gate (2 at a time, 250 ms apart) and the 3-attempt JSON fetch.
use crate::error::{AppError, Res};
use async_compression::tokio::bufread::{GzipDecoder, ZlibDecoder};
use bytes::Bytes;
use futures_util::{Stream, TryStreamExt};
use once_cell::sync::Lazy;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use std::collections::HashMap;
use std::io;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, BufReader, ReadBuf};
use tokio::sync::Semaphore;
use tokio::time::Instant;
use tokio_util::io::StreamReader;
use url::Url;

pub static UA: Lazy<String> =
    Lazy::new(|| std::env::var("USER_AGENT").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "VLC/3.0.20 LibVLC/3.0.20".to_string()));

static CLIENT: Lazy<reqwest::Client> = Lazy::new(|| {
    reqwest::Client::builder()
        .no_proxy() // always connect directly (the system proxy is ignored)
        .redirect(reqwest::redirect::Policy::none()) // redirects are followed by hand (finalUrl, hop limit)
        .pool_idle_timeout(Duration::from_secs(8))
        .tcp_keepalive(Duration::from_secs(60))
        .build()
        .expect("http client")
});

pub fn client() -> &'static reqwest::Client {
    &CLIENT
}

#[derive(Clone, Debug)]
pub struct OpenOpts {
    pub headers: Vec<(String, String)>,
    pub timeout: Duration,
    pub max_redirects: u32,
}

impl OpenOpts {
    pub fn new() -> Self {
        OpenOpts { headers: Vec::new(), timeout: Duration::from_millis(20_000), max_redirects: 6 }
    }
    pub fn timeout_ms(mut self, ms: u64) -> Self {
        self.timeout = Duration::from_millis(ms);
        self
    }
    pub fn header(mut self, k: &str, v: impl Into<String>) -> Self {
        self.headers.push((k.to_string(), v.into()));
        self
    }
}

impl Default for OpenOpts {
    fn default() -> Self {
        Self::new()
    }
}

/// An open upstream response (headers received, body not read yet).
pub struct Upstream {
    pub resp: reqwest::Response,
    pub final_url: String,
}

impl Upstream {
    pub fn status(&self) -> u16 {
        self.resp.status().as_u16()
    }
    pub fn header(&self, name: &str) -> Option<&str> {
        self.resp.headers().get(name).and_then(|v| v.to_str().ok())
    }
    pub fn into_stream(self) -> impl Stream<Item = io::Result<Bytes>> + Send {
        body_stream(self.resp)
    }
}

pub fn body_stream(resp: reqwest::Response) -> impl Stream<Item = io::Result<Bytes>> + Send {
    // `without_url` wherever a request error becomes text: a provider address holds the username and password.
    resp.bytes_stream().map_err(|e| io::Error::new(io::ErrorKind::ConnectionReset, e.without_url().to_string()))
}

/// Maps a transport error to the plain-language texts the app shows. The address that failed is left out.
pub fn friendly(e: reqwest::Error) -> AppError {
    let e = e.without_url();
    let mut chain = String::new();
    let mut code: Option<&'static str> = None;
    let mut src: Option<&(dyn std::error::Error + 'static)> = Some(&e);
    while let Some(s) = src {
        if !chain.is_empty() {
            chain.push_str(": ");
        }
        chain.push_str(&s.to_string());
        if let Some(io) = s.downcast_ref::<io::Error>() {
            use io::ErrorKind::*;
            match io.kind() {
                ConnectionRefused => code = code.or(Some("ECONNREFUSED")),
                TimedOut => code = code.or(Some("ETIMEDOUT")),
                ConnectionReset | ConnectionAborted | BrokenPipe | UnexpectedEof => code = code.or(Some("ECONNRESET")),
                _ => {}
            }
        }
        src = s.source();
    }
    let low = chain.to_lowercase();
    if code.is_none() {
        if e.is_timeout() {
            code = Some("ETIMEDOUT");
        } else if low.contains("dns error")
            || low.contains("failed to lookup")
            || low.contains("no such host")
            || low.contains("not known") && low.contains("host")
        {
            code = Some(if low.contains("try again") || low.contains("temporary") { "EAI_AGAIN" } else { "ENOTFOUND" });
        } else if low.contains("certificate") && low.contains("expired") {
            code = Some("CERT_HAS_EXPIRED");
        } else if low.contains("unknownissuer")
            || low.contains("unknown issuer")
            || low.contains("self-signed")
            || low.contains("self signed")
        {
            code = Some("DEPTH_ZERO_SELF_SIGNED_CERT");
        } else if low.contains("connection closed")
            || low.contains("connection reset")
            || low.contains("incomplete")
            || low.contains("channel closed")
            || e.is_body()
            || e.is_decode()
        {
            code = Some("ECONNRESET");
        }
    }
    let text = match code {
        Some("ECONNREFUSED") => Some("The provider refused the connection. Check the address and port."),
        Some("ENOTFOUND") => Some("That server address could not be found. Check the spelling."),
        Some("EAI_AGAIN") => Some("That server address could not be found. Check your internet connection."),
        Some("ETIMEDOUT") => Some("The provider did not answer in time."),
        Some("ECONNRESET") => Some("The connection to the provider was interrupted."),
        Some("CERT_HAS_EXPIRED") => Some("The provider's security certificate has expired."),
        Some("DEPTH_ZERO_SELF_SIGNED_CERT") => Some("The provider's security certificate is not trusted."),
        _ => None,
    };
    match (text, code) {
        (Some(t), Some(c)) => AppError::coded(c, t),
        _ => AppError::new(chain),
    }
}

/// Opens a request and follows redirects. Only GET.
pub async fn open(url: &str, opts: &OpenOpts) -> Res<Upstream> {
    let mut target = url.to_string();
    let mut hops = 0u32;
    loop {
        let parsed = Url::parse(&target).map_err(|_| AppError::new("Invalid URL"))?;
        if parsed.scheme() != "http" && parsed.scheme() != "https" {
            return Err(AppError::new("Only http and https links are supported"));
        }
        let mut headers = HeaderMap::new();
        headers.insert(
            reqwest::header::USER_AGENT,
            HeaderValue::from_str(&UA).unwrap_or_else(|_| HeaderValue::from_static("VLC/3.0.20 LibVLC/3.0.20")),
        );
        headers.insert(reqwest::header::ACCEPT, HeaderValue::from_static("*/*"));
        headers.insert(reqwest::header::ACCEPT_ENCODING, HeaderValue::from_static("identity"));
        for (k, v) in &opts.headers {
            if let (Ok(n), Ok(val)) = (HeaderName::from_bytes(k.to_ascii_lowercase().as_bytes()), HeaderValue::from_str(v)) {
                headers.insert(n, val);
            }
        }
        let send = CLIENT.get(parsed.clone()).headers(headers).send();
        let resp = match tokio::time::timeout(opts.timeout, send).await {
            Err(_) => return Err(AppError::new("The provider did not answer in time")),
            Ok(Err(e)) => return Err(friendly(e)),
            Ok(Ok(r)) => r,
        };
        let st = resp.status().as_u16();
        if matches!(st, 301 | 302 | 303 | 307 | 308) {
            if let Some(loc) = resp.headers().get(reqwest::header::LOCATION).and_then(|v| v.to_str().ok()) {
                hops += 1;
                if hops > opts.max_redirects {
                    return Err(AppError::new("Too many redirects"));
                }
                target = parsed.join(loc).map_err(|_| AppError::new("Invalid URL"))?.to_string();
                continue;
            }
        }
        return Ok(Upstream { resp, final_url: parsed.to_string() });
    }
}

/// Wraps a reader and turns read errors into a clean end of stream (a damaged compressed tail ends the data
/// instead of failing the whole download).
struct Lenient<R>(R);

impl<R: AsyncRead + Unpin> AsyncRead for Lenient<R> {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        match Pin::new(&mut self.0).poll_read(cx, buf) {
            Poll::Ready(Err(_)) => Poll::Ready(Ok(())),
            other => other,
        }
    }
}

pub type BoxRead = Box<dyn AsyncRead + Send + Unpin>;

pub struct Decoded {
    pub reader: BoxRead,
    pub final_url: String,
    pub status: u16,
}

/// A decoded readable stream (gzip / deflate content-encoding and `.gz` files). Status >= 400 is an error.
pub async fn open_decoded(url: &str, mut opts: OpenOpts) -> Res<Decoded> {
    if !opts.headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("accept-encoding")) {
        opts.headers.push(("accept-encoding".into(), "gzip".into()));
    }
    let up = open(url, &opts).await?;
    let status = up.status();
    if status >= 400 {
        return Err(AppError::http(status));
    }
    let enc = up.header("content-encoding").unwrap_or("").to_lowercase();
    let final_url = up.final_url.clone();
    let is_gz_name = {
        let l = final_url.to_lowercase();
        l.ends_with(".gz") || l.contains(".gz?")
    };
    let raw = StreamReader::new(up.into_stream());
    let reader: BoxRead = if enc == "gzip" || (enc != "deflate" && is_gz_name) {
        let mut d = GzipDecoder::new(BufReader::new(raw));
        d.multiple_members(true);
        Box::new(Lenient(d))
    } else if enc == "deflate" {
        Box::new(Lenient(ZlibDecoder::new(BufReader::new(raw))))
    } else {
        Box::new(raw)
    };
    Ok(Decoded { reader, final_url, status })
}

fn read_err(e: io::Error) -> AppError {
    let _ = e;
    AppError::coded("ECONNRESET", "The connection to the provider was interrupted.")
}

#[derive(Clone, Debug)]
pub struct FetchOpts {
    pub timeout_ms: u64,
    pub limit: usize,
}

impl Default for FetchOpts {
    fn default() -> Self {
        FetchOpts { timeout_ms: 20_000, limit: 300 * 1024 * 1024 }
    }
}

impl FetchOpts {
    pub fn timeout(ms: u64) -> Self {
        FetchOpts { timeout_ms: ms, ..Default::default() }
    }
    pub fn limit(mut self, n: usize) -> Self {
        self.limit = n;
        self
    }
}

pub async fn read_limited(mut r: BoxRead, limit: usize) -> Res<Vec<u8>> {
    let mut out = Vec::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = r.read(&mut buf).await.map_err(read_err)?;
        if n == 0 {
            break;
        }
        if out.len() + n > limit {
            return Err(AppError::new("Response too large"));
        }
        out.extend_from_slice(&buf[..n]);
    }
    Ok(out)
}

pub async fn get_buffer(url: &str, o: &FetchOpts) -> Res<Vec<u8>> {
    let d = open_decoded(url, OpenOpts::new().timeout_ms(o.timeout_ms)).await?;
    read_limited(d.reader, o.limit).await
}

// ---------------------------------------------------------------- the per-host gate

struct Gate {
    sem: Semaphore,
    last: tokio::sync::Mutex<Option<Instant>>,
}

static GATES: Lazy<Mutex<HashMap<String, Arc<Gate>>>> = Lazy::new(|| Mutex::new(HashMap::new()));

/// Providers often refuse bursts. At most 2 jobs per host run at a time, started 250 ms apart.
pub async fn gated<T>(host: &str, fut: impl std::future::Future<Output = T>) -> T {
    let gate = {
        let mut g = GATES.lock().unwrap_or_else(|e| e.into_inner());
        g.entry(host.to_string()).or_insert_with(|| Arc::new(Gate { sem: Semaphore::new(2), last: tokio::sync::Mutex::new(None) })).clone()
    };
    let _permit = gate.sem.acquire().await.ok();
    {
        let mut last = gate.last.lock().await;
        if let Some(l) = *last {
            let due = l + Duration::from_millis(250);
            let now = Instant::now();
            if due > now {
                tokio::time::sleep(due - now).await;
            }
        }
        *last = Some(Instant::now());
    }
    fut.await
}

const TRANSIENT: [u16; 14] = [403, 404, 408, 425, 429, 500, 502, 503, 504, 509, 520, 521, 522, 524];

fn is_transient(e: &AppError) -> bool {
    (e.http && e.status.is_some_and(|s| TRANSIENT.contains(&s)))
        || matches!(e.code, Some("ETIMEDOUT") | Some("ECONNRESET") | Some("ECONNREFUSED"))
        || e.message.contains("did not answer in time")
        || e.message.contains("interrupted")
}

pub fn host_of(url: &str) -> Res<String> {
    let u = Url::parse(url).map_err(|_| AppError::new("Invalid URL"))?;
    let h = u.host_str().unwrap_or("").to_string();
    Ok(match u.port() {
        Some(p) => format!("{h}:{p}"),
        None => h,
    })
}

/// Fetches a provider URL through the gate with up to 3 attempts and returns the body
/// (byte order mark removed). Parsing happens in the caller; a parse error is never retried.
pub async fn get_json_bytes(url: &str, o: &FetchOpts) -> Res<Vec<u8>> {
    let host = host_of(url)?;
    let mut last: Option<AppError> = None;
    for attempt in 0..3u64 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(900 * attempt)).await;
        }
        match gated(&host, get_buffer(url, o)).await {
            Ok(mut buf) => {
                if buf.starts_with(&[0xEF, 0xBB, 0xBF]) {
                    buf.drain(..3);
                }
                return Ok(buf);
            }
            Err(e) => {
                if !is_transient(&e) {
                    return Err(e);
                }
                last = Some(e);
            }
        }
    }
    let mut e = last.unwrap_or_else(|| AppError::new("The provider did not answer"));
    if e.http {
        e.message =
            format!("The provider answered HTTP {} (tried 3 times). Check the address, or try again in a minute.", e.status.unwrap_or(0));
    }
    Err(e)
}

pub fn parse_json(buf: &[u8]) -> Res<serde_json::Value> {
    serde_json::from_slice(buf).map_err(|_| AppError::new("The provider returned an unreadable answer"))
}

/// Like `get_json_bytes`, parsed as JSON.
pub async fn get_json(url: &str, o: &FetchOpts) -> Res<serde_json::Value> {
    let buf = get_json_bytes(url, o).await?;
    if buf.len() > 256 * 1024 {
        return tokio::task::spawn_blocking(move || parse_json(&buf))
            .await
            .map_err(|_| AppError::new("The provider returned an unreadable answer"))?;
    }
    parse_json(&buf)
}
