//! Stream proxy: lets the browser play provider streams (no CORS / mixed-content
//! limits), forwards Range requests and rewrites HLS playlists so every segment also goes through here.
use crate::error::Res;
use crate::js::{b64u, js_trim};
use crate::resp::{self, Resp};
use crate::util::{self, OpenOpts, Upstream};
use axum::body::Body;
use axum::http::{HeaderMap, Response};
use futures_util::StreamExt;
use once_cell::sync::Lazy;
use regex::Regex;
use url::Url;

static RE_URI: Lazy<Regex> = Lazy::new(|| Regex::new(r#"URI="([^"]+)""#).expect("regex"));

/// Rewrites every URL of an HLS playlist with `prox` (which gets the absolute address).
pub fn rewrite_lines(text: &str, base: &str, prox: &dyn Fn(&str) -> String) -> String {
    let base = Url::parse(base).ok();
    let abs = |u: &str| -> Option<String> { Some(prox(base.as_ref()?.join(u).ok()?.as_str())) };
    text.split('\n')
        .map(|l| {
            let l = l.strip_suffix('\r').unwrap_or(l);
            let line = js_trim(l);
            if line.is_empty() {
                return l.to_string();
            }
            if line.starts_with('#') {
                return RE_URI
                    .replace_all(line, |c: &regex::Captures| match abs(&c[1]) {
                        Some(p) => format!("URI=\"{p}\""),
                        None => c[0].to_string(),
                    })
                    .into_owned();
            }
            abs(line).unwrap_or_else(|| l.to_string())
        })
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn rewrite_playlist(text: &str, base: &str, token: &str) -> String {
    rewrite_lines(text, base, &|abs| format!("/p?t={token}&u={}", b64u(abs)))
}

const PASS: [&str; 6] = ["content-type", "content-length", "content-range", "accept-ranges", "last-modified", "etag"];

/// Opens `url` (forwarding the client's Range) and answers with it. `extra` headers go on every answer.
pub async fn proxy_to(url: &str, req_headers: &HeaderMap, token: &str, extra: &[(&str, &str)]) -> Resp {
    let mut opts = OpenOpts::new().timeout_ms(25_000);
    if let Some(r) = req_headers.get("range").and_then(|v| v.to_str().ok()) {
        opts = opts.header("range", r);
    }
    let r = answer(util::open(url, &opts).await, token).await;
    resp::with(r, extra)
}

fn path_of(up: &Upstream) -> String {
    Url::parse(&up.final_url).map(|u| u.path().to_lowercase()).unwrap_or_default()
}

/// Whether an upstream answer is (by its type or its address) an HLS playlist.
pub(crate) fn is_playlist(up: &Upstream) -> bool {
    let ct = up.header("content-type").unwrap_or("").to_lowercase();
    let path = path_of(up);
    ct.contains("mpegurl") || path.ends_with(".m3u8") || path.ends_with(".m3u")
}

/// Turns what opening the address gave into the answer for the client.
pub(crate) async fn answer(opened: Res<Upstream>, token: &str) -> Resp {
    let up = match opened {
        Ok(u) => u,
        Err(err) => {
            let mut r = resp::text(502, err.message);
            r.headers_mut().remove("cache-control");
            resp::set(&mut r, "x-upstream-error", "1");
            return r;
        }
    };
    let status = up.status();
    if status >= 400 {
        let mut r = resp::text(if status == 416 { 416 } else { 502 }, format!("The provider answered HTTP {status}"));
        r.headers_mut().remove("cache-control");
        resp::set(&mut r, "x-upstream-status", &status.to_string());
        return r;
    }

    let ct = up.header("content-type").unwrap_or("").to_string();

    if is_playlist(&up) {
        let final_url = up.final_url.clone();
        let mut stream = Box::pin(up.into_stream());
        let mut data: Vec<u8> = Vec::new();
        while let Some(chunk) = stream.next().await {
            let Ok(c) = chunk else { break };
            if data.len() + c.len() > 8_000_000 {
                break;
            }
            data.extend_from_slice(&c);
        }
        drop(stream);
        let text = String::from_utf8_lossy(&data).into_owned();
        if text.starts_with("#EXTM3U") || js_trim(&text).starts_with("#EXTM3U") {
            let body = rewrite_playlist(&text, &final_url, token).into_bytes();
            let len = body.len().to_string();
            let mut r = Response::new(Body::from(body));
            resp::set(&mut r, "content-type", "application/vnd.apple.mpegurl");
            resp::set(&mut r, "content-length", &len);
            resp::set(&mut r, "cache-control", "no-store");
            return r;
        }
        let mut r = Response::new(Body::from(data));
        *r.status_mut() = resp::status(status);
        resp::set(&mut r, "content-type", if ct.is_empty() { "application/octet-stream" } else { &ct });
        return r;
    }

    let mut r = head_of(&up);
    *r.body_mut() = Body::from_stream(up.into_stream());
    r
}

/// The status and headers passed on for an upstream answer that is not a playlist, with the body still to be set.
pub(crate) fn head_of(up: &Upstream) -> Resp {
    let mut r = Response::new(Body::empty());
    *r.status_mut() = resp::status(up.status());
    for h in PASS {
        if let Some(v) = up.header(h) {
            resp::set(&mut r, h, v);
        }
    }
    if r.headers().get("content-type").is_none() {
        resp::set(&mut r, "content-type", if path_of(up).ends_with(".ts") { "video/mp2t" } else { "application/octet-stream" });
    }
    resp::set(&mut r, "cache-control", "no-store");
    r
}
