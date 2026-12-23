//! Share a live channel with people you know. One connection to the provider is
//! fanned out to every viewer, through a small separate listener that serves only `/v/<random key>/...`
//! and nothing else of My TV.
use crate::assets::{Web, VIEWER_HTML};
use crate::catalog::Catalog;
use crate::error::{AppError, Res};
use crate::js::*;
use crate::proxy;
use crate::resp::{self, Resp};
use crate::store::{lock, random_hex, Source};
use crate::tunnel::Tunnel;
use crate::util::{self, OpenOpts};
use axum::body::{Body, Bytes};
use axum::http::{Method, Request};
use axum::serve::ListenerExt;
use futures_util::future::{BoxFuture, Shared};
use futures_util::{FutureExt, Stream, StreamExt};
use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::{json, Value};
use std::borrow::Cow;
use std::collections::{HashMap, VecDeque};
use std::io;
use std::pin::Pin;
use std::sync::atomic::{AtomicU16, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver, UnboundedSender};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

const MAX_SESSIONS: usize = 4;
const MAX_VIEWERS: usize = 50;
const MAX_MINUTES: u64 = 24 * 60;
const CORS: [(&str, &str); 1] = [("access-control-allow-origin", "*")];

static RE_PATH: Lazy<Regex> = Lazy::new(|| Regex::new(r"^/v/([a-f0-9]{32})(/[^?]*)?$").expect("regex"));
static RE_LIB: Lazy<Regex> = Lazy::new(|| Regex::new(r"^/lib/([A-Za-z0-9_.]+)$").expect("regex"));
static RE_VID: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[A-Za-z0-9_-]{6,40}$").expect("regex"));
static RE_HTTP: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^https?://").expect("regex"));
static RE_M3U: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)\.m3u8?($|\?)").expect("regex"));

fn html_esc(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&#39;")
}

fn lib_file(name: &str) -> Option<&'static str> {
    match name {
        "mpegts.js" => Some("vendor/mpegts.js"),
        "hls.js" => Some("vendor/hls.min.js"),
        _ => None,
    }
}

struct Viewer {
    tx: UnboundedSender<Bytes>,
    queued: Arc<AtomicUsize>,
}

struct Hub {
    cancel: CancellationToken,
}

#[derive(Default)]
struct Inner {
    max: usize,
    expires: Option<u64>,
    timer: Option<JoinHandle<()>>,
    viewers: HashMap<u64, Viewer>,
    next_vid: u64,
    hv: HashMap<String, u64>,
    hub: Option<Arc<Hub>>,
    idle: Option<JoinHandle<()>>,
    error: Option<String>,
}

struct Fetched {
    body: Bytes,
    final_url: String,
    ct: String,
}

type Pending = Shared<BoxFuture<'static, Result<Arc<Fetched>, String>>>;

#[derive(Default)]
struct Cache {
    map: HashMap<String, (u64, Pending)>,
    order: VecDeque<String>,
}

pub struct Session {
    pub key: String,
    pub source: Source,
    pub id: Value,
    id_str: String,
    pub title: String,
    pub ts: bool,
    root_url: String,
    pub created: u64,
    origin: Mutex<Option<String>>,
    inner: Mutex<Inner>,
    cache: Mutex<Cache>,
    bytes: AtomicU64,
}

impl Session {
    pub fn origin(&self) -> Option<String> {
        lock(&self.origin).clone()
    }
    pub fn set_origin(&self, o: String) {
        *lock(&self.origin) = Some(o);
    }
    fn count(&self, inner: &mut Inner) -> usize {
        if self.ts {
            return inner.viewers.len();
        }
        let now = now_ms();
        inner.hv.retain(|_, t| now.saturating_sub(*t) <= 20_000);
        inner.hv.len()
    }
}

pub struct CreateArgs {
    pub source: Source,
    pub id: Value,
    pub title: Option<Value>,
    pub max: Option<Value>,
    pub minutes: Option<Value>,
}

pub struct Share {
    catalog: Arc<Catalog>,
    tunnel: Arc<Tunnel>,
    sessions: Mutex<Vec<Arc<Session>>>,
    listener: tokio::sync::Mutex<bool>,
    port: AtomicU16,
}

fn clamp_max(v: Option<&Value>, fallback: usize) -> usize {
    let n = v.map_or(f64::NAN, to_number).floor();
    let n = if n.is_finite() && n != 0.0 { n } else { fallback as f64 };
    n.min(MAX_VIEWERS as f64).max(1.0) as usize
}

/// A viewer of the TS stream: the body of its response. Dropping it (the guest left) frees the slot.
struct ViewerStream {
    rx: UnboundedReceiver<Bytes>,
    queued: Arc<AtomicUsize>,
    _guard: ViewerGuard,
}

struct ViewerGuard {
    share: Arc<Share>,
    session: Arc<Session>,
    vid: u64,
}

impl Drop for ViewerGuard {
    fn drop(&mut self) {
        self.share.viewer_closed(&self.session, self.vid);
    }
}

impl Stream for ViewerStream {
    type Item = Result<Bytes, io::Error>;
    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        match self.rx.poll_recv(cx) {
            Poll::Ready(Some(b)) => {
                self.queued.fetch_sub(b.len().min(self.queued.load(Ordering::Relaxed)), Ordering::Relaxed);
                Poll::Ready(Some(Ok(b)))
            }
            // The sender is dropped when the viewer is cut off or the share stops: end the connection abruptly.
            Poll::Ready(None) => Poll::Ready(Some(Err(io::Error::new(io::ErrorKind::ConnectionAborted, "closed")))),
            Poll::Pending => Poll::Pending,
        }
    }
}

impl Share {
    pub fn new(catalog: Arc<Catalog>, tunnel: Arc<Tunnel>) -> Arc<Share> {
        Arc::new(Share {
            catalog,
            tunnel,
            sessions: Mutex::new(Vec::new()),
            listener: tokio::sync::Mutex::new(false),
            port: AtomicU16::new(0),
        })
    }

    pub fn port(&self) -> u16 {
        self.port.load(Ordering::Relaxed)
    }

    pub fn local_base(&self) -> String {
        format!("http://127.0.0.1:{}", self.port())
    }

    // ------------------------------------------------------------------ listener

    async fn ensure_server(self: &Arc<Self>) -> Res<u16> {
        let mut started = self.listener.lock().await;
        if *started {
            return Ok(self.port());
        }
        let preferred = std::env::var("SHARE_PORT").ok().and_then(|p| p.trim().parse::<u16>().ok()).filter(|p| *p != 0).unwrap_or(8789);
        // loopback only: the tunnel connects from this PC
        let listener = match TcpListener::bind(("127.0.0.1", preferred)).await {
            Ok(l) => l,
            Err(e) if e.kind() == io::ErrorKind::AddrInUse => TcpListener::bind(("127.0.0.1", 0)).await?,
            Err(e) => return Err(e.into()),
        };
        let port = listener.local_addr()?.port();
        self.port.store(port, Ordering::Relaxed);
        let me = self.clone();
        let app = axum::Router::new().fallback(move |req: Request<Body>| {
            let me = me.clone();
            async move {
                let r = me.handle(req).await;
                resp::with(
                    r,
                    &[("x-content-type-options", "nosniff"), ("referrer-policy", "no-referrer"), ("x-robots-tag", "noindex, nofollow")],
                )
            }
        });
        let listener = listener.tap_io(|tcp| {
            let _ = tcp.set_nodelay(true);
        });
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        *started = true;
        Ok(port)
    }

    fn session(&self, key: &str) -> Option<Arc<Session>> {
        lock(&self.sessions).iter().find(|s| s.key == key).cloned()
    }

    async fn handle(self: Arc<Self>, req: Request<Body>) -> Resp {
        let (parts, _) = req.into_parts();
        let path = parts.uri.path().to_string();
        let q = Query::parse(parts.uri.query());
        let Some(m) = RE_PATH.captures(&path) else { return resp::text(404, "Not found") };
        let key = m[1].to_string();
        let sub = m.get(2).map_or("", |x| x.as_str()).to_string();
        if parts.method == Method::OPTIONS {
            let mut r = resp::text(204, Body::empty());
            r.headers_mut().clear();
            return resp::with(r, &[("access-control-allow-origin", "*"), ("access-control-allow-headers", "range")]);
        }
        if parts.method != Method::GET && parts.method != Method::HEAD {
            return resp::text(405, "Method not allowed");
        }
        let Some(s) = self.session(&key) else {
            return if sub.is_empty() { resp::text(404, "This share has ended.") } else { resp::text(404, "Not found") };
        };
        if sub.is_empty() {
            let html = VIEWER_HTML.replace("{{TITLE}}", &html_esc(&s.title)).replace("{{KEY}}", &s.key);
            let mut r = Resp::new(Body::from(html));
            return resp::with(
                r_headers(&mut r),
                &[
                    ("content-type", "text/html; charset=utf-8"),
                    ("cache-control", "no-store"),
                    ("content-security-policy", "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; media-src 'self' blob:; connect-src 'self'; worker-src 'self' blob:; img-src 'self' data:"),
                ],
            );
        }
        if sub == "/status" {
            // Guests are told nothing about the provider: what went wrong is only for the person sharing.
            let (viewers, max) = {
                let mut inner = lock(&s.inner);
                (s.count(&mut inner), inner.max)
            };
            let r = resp::json(200, &json!({ "title": s.title, "mode": if s.ts { "ts" } else { "hls" }, "viewers": viewers, "max": max }));
            return resp::with(r, &CORS);
        }
        if let Some(lm) = RE_LIB.captures(&sub) {
            if let Some(file) = lib_file(&lm[1]) {
                return match Web::get(file) {
                    None => resp::text(404, "Not found"),
                    Some(f) => {
                        let bytes = match f.data {
                            Cow::Borrowed(b) => Bytes::from_static(b),
                            Cow::Owned(v) => Bytes::from(v),
                        };
                        let r = Resp::new(Body::from(bytes));
                        let mut r =
                            resp::with(r, &[("content-type", "text/javascript; charset=utf-8"), ("cache-control", "public, max-age=3600")]);
                        r.headers_mut().remove("content-length");
                        r
                    }
                };
            }
        }
        if sub == "/live.ts" && s.ts {
            return self.attach_ts(&s);
        }
        if !s.ts && (sub == "/index.m3u8" || sub == "/h") {
            return self.hls_serve(&s, &q, sub == "/h").await;
        }
        resp::text(404, "Not found")
    }

    // ------------------------------------------------------------------ TS: one upstream connection, copied to everyone

    fn attach_ts(self: &Arc<Self>, s: &Arc<Session>) -> Resp {
        let (rx, queued, vid, need_hub) = {
            let mut inner = lock(&s.inner);
            if inner.viewers.len() >= inner.max {
                let mut r = resp::text(503, "This stream is full");
                r.headers_mut().clear();
                return resp::with(r, &[("content-type", "text/plain"), ("retry-after", "5"), ("access-control-allow-origin", "*")]);
            }
            let (tx, rx) = unbounded_channel::<Bytes>();
            let queued = Arc::new(AtomicUsize::new(0));
            inner.next_vid += 1;
            let vid = inner.next_vid;
            inner.viewers.insert(vid, Viewer { tx, queued: queued.clone() });
            if let Some(t) = inner.idle.take() {
                t.abort();
            }
            (rx, queued, vid, inner.hub.is_none())
        };
        if need_hub {
            self.start_hub(s);
        }
        let stream = ViewerStream { rx, queued, _guard: ViewerGuard { share: self.clone(), session: s.clone(), vid } };
        let mut r = Resp::new(Body::from_stream(stream));
        for (k, v) in [
            ("content-type", "video/mp2t"),
            ("cache-control", "no-store"),
            ("x-accel-buffering", "no"),
            ("access-control-allow-origin", "*"),
        ] {
            resp::set(&mut r, k, v);
        }
        r
    }

    fn viewer_closed(self: &Arc<Self>, s: &Arc<Session>, vid: u64) {
        let mut inner = lock(&s.inner);
        inner.viewers.remove(&vid);
        if inner.viewers.is_empty() {
            if let Some(t) = inner.idle.take() {
                t.abort();
            }
            let (me, s2) = (self.clone(), s.clone());
            // nobody watching: give the provider connection back after a while
            inner.idle = Some(tokio::spawn(async move {
                tokio::time::sleep(Duration::from_secs(15)).await;
                me.stop_hub(&s2);
            }));
        }
    }

    fn start_hub(self: &Arc<Self>, s: &Arc<Session>) {
        let hub = Arc::new(Hub { cancel: CancellationToken::new() });
        lock(&s.inner).hub = Some(hub.clone());
        let (me, s2) = (self.clone(), s.clone());
        tokio::spawn(async move { me.run_hub(s2, hub).await });
    }

    fn stop_hub(&self, s: &Session) {
        let mut inner = lock(&s.inner);
        if let Some(h) = inner.hub.take() {
            h.cancel.cancel();
        }
    }

    fn hub_is_current(s: &Session, hub: &Arc<Hub>) -> bool {
        lock(&s.inner).hub.as_ref().is_some_and(|h| Arc::ptr_eq(h, hub))
    }

    async fn run_hub(self: Arc<Self>, s: Arc<Session>, hub: Arc<Hub>) {
        let mut fails = 0u32;
        loop {
            if hub.cancel.is_cancelled() || !Self::hub_is_current(&s, &hub) {
                return;
            }
            let t0 = Instant::now();
            if let Err(e) = self.hub_once(&s, &hub).await {
                if hub.cancel.is_cancelled() {
                    return;
                }
                lock(&s.inner).error = Some(e.message);
            }
            if hub.cancel.is_cancelled() || !Self::hub_is_current(&s, &hub) {
                return;
            }
            fails = if t0.elapsed() < Duration::from_secs(5) { fails + 1 } else { 0 };
            if fails >= 5 {
                // the provider keeps refusing: tell the viewers instead of looping forever
                let mut inner = lock(&s.inner);
                if inner.error.is_none() {
                    inner.error = Some("The stream keeps stopping".into());
                }
                inner.viewers.clear();
                if inner.hub.as_ref().is_some_and(|h| Arc::ptr_eq(h, &hub)) {
                    inner.hub = None;
                }
                return;
            }
            tokio::select! {
                _ = hub.cancel.cancelled() => return,
                _ = tokio::time::sleep(Duration::from_millis((800 * (fails as u64 + 1)).min(5000))) => {}
            }
        }
    }

    async fn hub_once(&self, s: &Arc<Session>, hub: &Arc<Hub>) -> Res<()> {
        let url = self.catalog.stream_url(&s.source, "live", &s.id_str, Some("ts"), None).await?;
        let oo = OpenOpts::new().timeout_ms(25_000);
        let up = tokio::select! {
            _ = hub.cancel.cancelled() => return Ok(()),
            r = util::open(&url, &oo) => r?,
        };
        if up.status() >= 400 {
            return Err(AppError::new(format!("The provider answered HTTP {}", up.status())));
        }
        lock(&s.inner).error = None;
        let mut stream = Box::pin(up.into_stream());
        loop {
            tokio::select! {
                _ = hub.cancel.cancelled() => return Ok(()),
                next = stream.next() => match next {
                    Some(Ok(c)) => Self::broadcast(s, c),
                    _ => return Ok(()),
                }
            }
        }
    }

    fn broadcast(s: &Session, chunk: Bytes) {
        let len = chunk.len();
        s.bytes.fetch_add(len as u64, Ordering::Relaxed);
        let mut inner = lock(&s.inner);
        inner.viewers.retain(|_, v| {
            if v.queued.load(Ordering::Relaxed) > 8_000_000 {
                return false; // more than 8 MB waiting: this guest is too slow, cut them off
            }
            v.queued.fetch_add(len, Ordering::Relaxed);
            v.tx.send(chunk.clone()).is_ok()
        });
    }

    // ------------------------------------------------------------------ HLS: fetch each playlist/segment once, serve to all

    async fn fetch_once(self: &Arc<Self>, s: &Arc<Session>, url: &str, ttl_ms: u64) -> Result<Arc<Fetched>, String> {
        let pending = {
            let mut c = lock(&s.cache);
            let now = now_ms();
            if let Some((at, p)) = c.map.get(url) {
                if now.saturating_sub(*at) < ttl_ms {
                    p.clone()
                } else {
                    let p = Self::spawn_fetch(s, url);
                    c.map.insert(url.to_string(), (now, p.clone()));
                    p
                }
            } else {
                let p = Self::spawn_fetch(s, url);
                c.map.insert(url.to_string(), (now, p.clone()));
                c.order.push_back(url.to_string());
                while c.map.len() > 24 {
                    match c.order.pop_front() {
                        Some(old) => {
                            c.map.remove(&old);
                        }
                        None => break,
                    }
                }
                p
            }
        };
        pending.await
    }

    fn spawn_fetch(s: &Arc<Session>, url: &str) -> Pending {
        let (url, s2) = (url.to_string(), s.clone());
        let handle = tokio::spawn(async move {
            let r = Self::fetch(&url).await;
            if r.is_err() {
                lock(&s2.cache).map.remove(&url);
            }
            r
        });
        async move { handle.await.unwrap_or_else(|_| Err("internal error".to_string())) }.boxed().shared()
    }

    async fn fetch(url: &str) -> Result<Arc<Fetched>, String> {
        let up = util::open(url, &OpenOpts::new().timeout_ms(20_000)).await.map_err(|e| e.message)?;
        if up.status() >= 400 {
            return Err(format!("The provider answered HTTP {}", up.status()));
        }
        let ct = up.header("content-type").unwrap_or("").to_string();
        let final_url = up.final_url.clone();
        let mut stream = Box::pin(up.into_stream());
        let mut body: Vec<u8> = Vec::new();
        while let Some(c) = stream.next().await {
            let c = c.map_err(|_| "The connection to the provider was interrupted.".to_string())?;
            if body.len() + c.len() > 64_000_000 {
                return Err("Too large".to_string());
            }
            body.extend_from_slice(&c);
        }
        Ok(Arc::new(Fetched { body: Bytes::from(body), final_url, ct }))
    }

    async fn hls_serve(self: &Arc<Self>, s: &Arc<Session>, q: &Query, is_child: bool) -> Resp {
        let vid = q.get("v").unwrap_or("").to_string();
        if !RE_VID.is_match(&vid) {
            return resp::text(400, "Bad request");
        }
        {
            let mut inner = lock(&s.inner);
            let has = inner.hv.contains_key(&vid);
            if !has && s.count(&mut inner) >= inner.max {
                let mut r = resp::text(503, "This stream is full");
                r.headers_mut().clear();
                return resp::with(r, &[("content-type", "text/plain"), ("retry-after", "5"), ("access-control-allow-origin", "*")]);
            }
            inner.hv.insert(vid.clone(), now_ms());
        }
        let mut target = s.root_url.clone();
        if is_child {
            target = unb64u(q.get("x").unwrap_or(""));
            if !RE_HTTP.is_match(&target) {
                return resp::text(400, "Bad request");
            }
        }
        let ttl = if RE_M3U.is_match(&target) { 1500 } else { 120_000 };
        let r = match self.fetch_once(s, &target, ttl).await {
            Ok(r) => r,
            Err(e) => {
                lock(&s.inner).error = Some(e);
                return resp::with(resp::text(502, "The channel could not be loaded"), &CORS);
            }
        };
        lock(&s.inner).error = None;
        let head = String::from_utf8_lossy(&r.body[..r.body.len().min(16)]).into_owned();
        if js_trim(&head).starts_with("#EXTM3U") {
            let key = s.key.clone();
            let text = String::from_utf8_lossy(&r.body).into_owned();
            let out = proxy::rewrite_lines(&text, &r.final_url, &|abs| format!("/v/{key}/h?x={}&v={vid}", b64u(abs)));
            let mut resp = Resp::new(Body::from(out));
            for (k, v) in
                [("content-type", "application/vnd.apple.mpegurl"), ("cache-control", "no-store"), ("access-control-allow-origin", "*")]
            {
                resp::set(&mut resp, k, v);
            }
            return resp;
        }
        let mut resp = Resp::new(Body::from(r.body.clone()));
        let ct = if r.ct.is_empty() { "video/mp2t".to_string() } else { r.ct.clone() };
        for (k, v) in [("content-type", ct.as_str()), ("cache-control", "no-store"), ("access-control-allow-origin", "*")] {
            resp::set(&mut resp, k, v);
        }
        resp
    }

    // ------------------------------------------------------------------ sessions

    pub fn info(&self, s: &Session) -> Value {
        let (viewers, max, expires, error) = {
            let mut inner = lock(&s.inner);
            (s.count(&mut inner), inner.max, inner.expires, inner.error.clone())
        };
        json!({ "key": s.key, "title": s.title, "channel": s.id, "mode": if s.ts { "ts" } else { "hls" }, "max": max, "viewers": viewers, "expires": expires, "error": error, "created": s.created })
    }

    /// Minutes until the share ends; 0 (or less) means it stays on until you stop it. Not given: 3 hours.
    fn arm(self: &Arc<Self>, s: &Arc<Session>, minutes: Option<&Value>) {
        let mut m = match minutes {
            None | Some(Value::Null) => 180.0,
            Some(Value::String(t)) if t.is_empty() => 180.0,
            Some(v) => to_number(v).floor(),
        };
        if !m.is_finite() {
            m = 180.0;
        }
        let m: u64 = if m <= 0.0 { 0 } else { (m as u64).min(MAX_MINUTES) };
        let mut inner = lock(&s.inner);
        if let Some(t) = inner.timer.take() {
            t.abort();
        }
        if m == 0 {
            inner.expires = None;
            return;
        }
        inner.expires = Some(now_ms() + m * 60_000);
        let (me, key) = (self.clone(), s.key.clone());
        inner.timer = Some(tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(m * 60)).await;
            me.stop(&key);
        }));
    }

    pub fn update(self: &Arc<Self>, key: &str, max: Option<&Value>, minutes: Option<&Value>) -> Res<Arc<Session>> {
        let s = self.session(key).ok_or_else(|| AppError::status(404, "That share has already ended."))?;
        if max.is_some() {
            let cur = lock(&s.inner).max;
            let n = clamp_max(max, cur);
            lock(&s.inner).max = n;
        }
        if minutes.is_some() {
            self.arm(&s, minutes);
        }
        Ok(s)
    }

    pub async fn create(self: &Arc<Self>, a: CreateArgs) -> Res<Arc<Session>> {
        let max = clamp_max(a.max.as_ref(), 3);
        let id_str = js_string(&a.id);
        let find_same = |me: &Share| me.sessions_snapshot().into_iter().find(|x| x.source.id == a.source.id && x.id_str == id_str);
        let reuse = |me: &Arc<Self>, same: Arc<Session>| {
            // one session per channel, so the provider is only ever asked once for it
            lock(&same.inner).max = max;
            me.arm(&same, a.minutes.as_ref());
            same
        };
        if let Some(same) = find_same(self) {
            return Ok(reuse(self, same));
        }
        if lock(&self.sessions).len() >= MAX_SESSIONS {
            return Err(AppError::status(400, format!("You can share up to {MAX_SESSIONS} channels at once. Stop one first.")));
        }
        let root_url = self.catalog.stream_url(&a.source, "live", &id_str, Some("ts"), None).await?;
        self.ensure_server().await?;
        let title: String = match &a.title {
            Some(v) if truthy(v) => js_string(v),
            _ => "Live channel".to_string(),
        }
        .chars()
        .take(120)
        .collect();
        let s = Arc::new(Session {
            key: random_hex(16),
            source: a.source.clone(),
            id: a.id.clone(),
            id_str: id_str.clone(),
            title,
            ts: !RE_M3U.is_match(&root_url),
            root_url,
            created: now_ms(),
            origin: Mutex::new(None),
            inner: Mutex::new(Inner { max, ..Default::default() }),
            cache: Mutex::new(Cache::default()),
            bytes: AtomicU64::new(0),
        });
        {
            let mut list = lock(&self.sessions);
            // someone else may have created it while we were waiting
            if let Some(same) = list.iter().find(|x| x.source.id == a.source.id && x.id_str == id_str).cloned() {
                drop(list);
                return Ok(reuse(self, same));
            }
            if list.len() >= MAX_SESSIONS {
                return Err(AppError::status(400, format!("You can share up to {MAX_SESSIONS} channels at once. Stop one first.")));
            }
            list.push(s.clone());
        }
        self.arm(&s, a.minutes.as_ref());
        self.tunnel.cancel_stop();
        Ok(s)
    }

    pub fn stop(self: &Arc<Self>, key: &str) -> bool {
        let s = {
            let mut list = lock(&self.sessions);
            let Some(pos) = list.iter().position(|s| s.key == key) else { return false };
            list.remove(pos)
        };
        {
            let mut inner = lock(&s.inner);
            if let Some(t) = inner.timer.take() {
                t.abort();
            }
            if let Some(t) = inner.idle.take() {
                t.abort();
            }
            if let Some(h) = inner.hub.take() {
                h.cancel.cancel();
            }
            inner.viewers.clear();
        }
        if lock(&self.sessions).is_empty() {
            self.tunnel.stop_later(60_000);
        }
        true
    }

    pub fn stop_all(self: &Arc<Self>) {
        let keys: Vec<String> = lock(&self.sessions).iter().map(|s| s.key.clone()).collect();
        for k in keys {
            self.stop(&k);
        }
    }

    fn sessions_snapshot(&self) -> Vec<Arc<Session>> {
        lock(&self.sessions).clone()
    }

    pub fn all(&self) -> Vec<Arc<Session>> {
        self.sessions_snapshot()
    }
}

fn r_headers(r: &mut Resp) -> Resp {
    std::mem::replace(r, Resp::new(Body::empty()))
}
