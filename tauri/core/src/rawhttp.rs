//! A small HTTP/1.1 server loop for the cast listener (port 8788).
//!
//! A TV is a picky client. A real Samsung showed an error with hyper's answers: hyper lowercases every header name
//! (the TV looks for `transferMode.dlna.org` and `contentFeatures.dlna.org` spelled exactly like that) and adds
//! `content-length: 0` to an empty HEAD answer, and cannot be told otherwise. So this listener reads requests and
//! writes answers by hand, in one fixed shape: DLNA headers first, then the others, then `Date`,
//! `Connection` (and `Keep-Alive`), then the length or `Transfer-Encoding: chunked`.
use crate::resp::Resp;
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, Uri};
use futures_util::future::BoxFuture;
use futures_util::StreamExt;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::tcp::{OwnedReadHalf, OwnedWriteHalf};
use tokio::net::{TcpListener, TcpStream};

/// Longest request head accepted.
const MAX_HEAD: usize = 16 * 1024;
/// Time a new connection gets to send its first request.
const FIRST_HEAD_TIMEOUT: Duration = Duration::from_secs(60);
/// Idle time kept open between two requests.
const KEEP_ALIVE: Duration = Duration::from_secs(5);

pub struct Request {
    pub addr: SocketAddr,
    pub method: Method,
    pub uri: Uri,
    pub headers: HeaderMap,
}

pub type Handler = Arc<dyn Fn(Request) -> BoxFuture<'static, Resp> + Send + Sync>;

pub async fn serve(listener: TcpListener, handler: Handler) {
    loop {
        match listener.accept().await {
            Ok((sock, addr)) => {
                let h = handler.clone();
                tokio::spawn(async move { conn(sock, addr, h).await });
            }
            Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
        }
    }
}

enum Head {
    Ok(Request, u8),
    Bad,
}

fn parse_head(raw: &[u8], addr: SocketAddr) -> Head {
    let mut hdrs = [httparse::EMPTY_HEADER; 100];
    let mut req = httparse::Request::new(&mut hdrs);
    let Ok(httparse::Status::Complete(_)) = req.parse(raw) else { return Head::Bad };
    let (Some(m), Some(p), Some(v)) = (req.method, req.path, req.version) else { return Head::Bad };
    let Ok(method) = Method::from_bytes(m.as_bytes()) else { return Head::Bad };
    let Ok(uri) = p.parse::<Uri>() else { return Head::Bad };
    let mut headers = HeaderMap::new();
    for h in req.headers.iter() {
        let (Ok(n), Ok(val)) = (HeaderName::from_bytes(h.name.as_bytes()), HeaderValue::from_bytes(h.value)) else { return Head::Bad };
        headers.append(n, val);
    }
    Head::Ok(Request { addr, method, uri, headers }, v)
}

async fn read_head(rd: &mut OwnedReadHalf, buf: &mut Vec<u8>, addr: SocketAddr) -> Option<Head> {
    loop {
        if let Some(i) = memchr::memmem::find(buf, b"\r\n\r\n") {
            let end = i + 4;
            let head = parse_head(&buf[..end], addr);
            buf.drain(..end);
            return Some(head);
        }
        if buf.len() > MAX_HEAD {
            return Some(Head::Bad);
        }
        let mut tmp = [0u8; 4096];
        match rd.read(&mut tmp).await {
            Ok(0) | Err(_) => return None,
            Ok(n) => buf.extend_from_slice(&tmp[..n]),
        }
    }
}

/// Resolves when the client has closed its end, so the upstream request can be aborted.
/// Anything the client sends meanwhile (a pipelined request) is kept in `buf`.
async fn peer_gone(rd: &mut OwnedReadHalf, buf: &mut Vec<u8>) {
    let mut tmp = [0u8; 1024];
    loop {
        match rd.read(&mut tmp).await {
            Ok(0) | Err(_) => return,
            Ok(n) => {
                buf.extend_from_slice(&tmp[..n]);
                if buf.len() > MAX_HEAD * 4 {
                    return;
                }
            }
        }
    }
}

fn wants_keep_alive(h: &HeaderMap, version: u8) -> bool {
    let tokens: Vec<String> = h
        .get_all("connection")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|s| s.split(','))
        .map(|t| t.trim().to_ascii_lowercase())
        .collect();
    let mut keep = if version == 1 { !tokens.iter().any(|t| t == "close") } else { tokens.iter().any(|t| t == "keep-alive") };
    // A request body is not read here, so the connection cannot be reused after it.
    let body = h.contains_key("transfer-encoding")
        || h.get("content-length").and_then(|v| v.to_str().ok()).and_then(|s| s.trim().parse::<u64>().ok()).is_some_and(|n| n > 0);
    if body {
        keep = false;
    }
    keep
}

async fn conn(sock: TcpStream, addr: SocketAddr, handler: Handler) {
    let _ = sock.set_nodelay(true);
    let (mut rd, mut wr) = sock.into_split();
    let mut buf: Vec<u8> = Vec::new();
    let mut wait = FIRST_HEAD_TIMEOUT;
    loop {
        let head = match tokio::time::timeout(wait, read_head(&mut rd, &mut buf, addr)).await {
            Ok(Some(h)) => h,
            _ => return,
        };
        wait = KEEP_ALIVE;
        let (req, version) = match head {
            Head::Ok(r, v) => (r, v),
            Head::Bad => {
                let _ = wr.write_all(b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n").await;
                return;
            }
        };
        let head_only = req.method == Method::HEAD;
        let keep = wants_keep_alive(&req.headers, version);
        let resp = tokio::select! {
            r = handler(req) => r,
            () = peer_gone(&mut rd, &mut buf) => return,
        };
        match send(&mut wr, &mut rd, &mut buf, resp, head_only, version, keep).await {
            Some(true) => {}
            Some(false) => {
                let _ = wr.shutdown().await;
                return;
            }
            None => return,
        }
    }
}

/// The exact spelling of the two DLNA header names the TV looks for.
fn wire_name(n: &str) -> &str {
    match n {
        "transfermode.dlna.org" => "transferMode.dlna.org",
        "contentfeatures.dlna.org" => "contentFeatures.dlna.org",
        other => other,
    }
}

/// Writes one answer. `Some(keep)` when it went out whole; `None` when the connection has to be dropped
/// (client gone, upstream failed half way, or the body did not match its declared length).
async fn send(
    wr: &mut OwnedWriteHalf,
    rd: &mut OwnedReadHalf,
    buf: &mut Vec<u8>,
    resp: Resp,
    head_only: bool,
    version: u8,
    mut keep: bool,
) -> Option<bool> {
    let (parts, body) = resp.into_parts();
    let code = parts.status.as_u16();
    let no_body = head_only || code == 204 || code == 304 || (100..200).contains(&code);
    let declared: Option<u64> =
        parts.headers.get("content-length").and_then(|v| v.to_str().ok()).and_then(|s| s.trim().parse::<u64>().ok());
    // A body is chunked unless the handler set `content-length` itself.
    let mut chunked = false;
    if !no_body && !parts.headers.contains_key("content-length") {
        if version == 1 {
            chunked = true;
        } else {
            keep = false; // HTTP/1.0 cannot chunk: the end of the body is the end of the connection
        }
    }

    let mut head: Vec<u8> = Vec::with_capacity(512);
    head.extend_from_slice(format!("HTTP/1.1 {} {}\r\n", code, parts.status.canonical_reason().unwrap_or("")).as_bytes());
    for dlna_pass in [true, false] {
        for (name, value) in &parts.headers {
            let n = name.as_str();
            if matches!(n, "connection" | "keep-alive" | "transfer-encoding" | "date") || n.ends_with(".dlna.org") != dlna_pass {
                continue;
            }
            head.extend_from_slice(wire_name(n).as_bytes());
            head.extend_from_slice(b": ");
            head.extend_from_slice(value.as_bytes());
            head.extend_from_slice(b"\r\n");
        }
    }
    head.extend_from_slice(format!("Date: {}\r\n", httpdate::fmt_http_date(SystemTime::now())).as_bytes());
    head.extend_from_slice(if keep { b"Connection: keep-alive\r\nKeep-Alive: timeout=5\r\n" } else { b"Connection: close\r\n" });
    if chunked {
        head.extend_from_slice(b"Transfer-Encoding: chunked\r\n");
    }
    head.extend_from_slice(b"\r\n");

    if no_body {
        wr.write_all(&head).await.ok()?;
        return Some(keep);
    }

    let mut stream = body.into_data_stream();
    let mut pending: Option<Vec<u8>> = Some(head);
    let mut sent: u64 = 0;
    loop {
        let next = tokio::select! {
            n = stream.next() => n,
            () = peer_gone(rd, buf) => return None,
        };
        let mut c = match next {
            None => break,
            Some(Err(_)) => return None,
            Some(Ok(c)) => c,
        };
        if let Some(d) = declared {
            let left = d.saturating_sub(sent);
            if c.len() as u64 > left {
                c.truncate(left as usize);
            }
        }
        if c.is_empty() {
            continue; // an empty chunk would end a chunked body
        }
        sent += c.len() as u64;
        if !chunked && pending.is_none() {
            wr.write_all(&c).await.ok()?;
            continue;
        }
        let mut out = pending.take().unwrap_or_default();
        if chunked {
            out.extend_from_slice(format!("{:x}\r\n", c.len()).as_bytes());
            out.extend_from_slice(&c);
            out.extend_from_slice(b"\r\n");
        } else {
            out.extend_from_slice(&c);
        }
        wr.write_all(&out).await.ok()?;
    }
    let mut tail = pending.take().unwrap_or_default();
    if chunked {
        tail.extend_from_slice(b"0\r\n\r\n");
    }
    if !tail.is_empty() {
        wr.write_all(&tail).await.ok()?;
    }
    if declared.is_some_and(|d| sent != d) {
        return None; // the upstream gave less than it promised: the client must see the connection break
    }
    Some(keep)
}
