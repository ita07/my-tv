//! Routing, security checks, static files and the `/api/*` endpoints of the main listener.
use crate::assets::{self, Web};
use crate::cast::{Cast, CastInfo, PlayArgs};
use crate::catalog::Catalog;
use crate::epg::Epg;
use crate::error::{AppError, Res};
use crate::js::*;
use crate::record::Recorder;
use crate::remote::Remote;
use crate::resp::{self, Resp};
use crate::share::{CreateArgs, Session, Share};
use crate::store::{new_id, random_hex, Source, Store, Xtream};
use crate::tunnel::Tunnel;
use axum::body::{Body, Bytes};
use axum::http::request::Parts;
use axum::http::Request;
use futures_util::StreamExt;
use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::{json, Map, Value};
use std::borrow::Cow;
use std::sync::Arc;
use tokio::io::AsyncWriteExt;
use url::Url;

pub struct AppState {
    pub store: Arc<Store>,
    pub catalog: Arc<Catalog>,
    pub epg: Arc<Epg>,
    pub rec: Arc<Recorder>,
    pub cast: Arc<Cast>,
    pub share: Arc<Share>,
    pub tunnel: Arc<Tunnel>,
    pub remote: Arc<Remote>,
    pub token: String,
    pub host: String,
}

impl AppState {
    pub fn new(data_dir: std::path::PathBuf, host: String) -> Res<Arc<AppState>> {
        let store = Store::open(data_dir)?;
        let catalog = Catalog::new(store.clone());
        let epg = Epg::new(catalog.clone());
        let rec = Recorder::new(&store);
        let cast = Cast::new(catalog.clone(), store.data.join("cast.log"));
        let tunnel = Tunnel::new();
        let share = Share::new(catalog.clone(), tunnel.clone());
        let remote = Remote::new(&store.data);
        Ok(Arc::new(AppState { store, catalog, epg, rec, cast, share, tunnel, remote, token: random_hex(16), host }))
    }

    /// Stops everything that runs in the background (shares, the tunnel, recordings) and saves the data.
    pub fn shutdown(&self) {
        self.share.stop_all();
        self.tunnel.stop();
        self.rec.stop_all();
        self.store.flush();
    }
}

const LOOPBACK: [&str; 4] = ["127.0.0.1", "localhost", "[::1]", "::1"];

static RE_PORT: Lazy<Regex> = Lazy::new(|| Regex::new(r":\d+$").expect("regex"));
static RE_PHP: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)/[^/]*\.php$").expect("regex"));
static RE_HTTP: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^https?://").expect("regex"));
static RE_M3U_EXT: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)\.m3u8?$").expect("regex"));
static RE_SRC: Lazy<Regex> = Lazy::new(|| Regex::new(r"^/api/sources/(\w+)(?:/(refresh))?$").expect("regex"));
static RE_STREAM: Lazy<Regex> = Lazy::new(|| Regex::new(r"^/s/(\w+)/(live|movie|series)/([^/]+)$").expect("regex"));
static RE_GUARDED: Lazy<Regex> = Lazy::new(|| Regex::new(r"^/(p|s|rec)(/|$)").expect("regex"));
static RE_PIN: Lazy<Regex> = Lazy::new(|| Regex::new(r"^\d{4}$").expect("regex"));

pub(crate) fn ct_eq(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn bad(msg: &str) -> AppError {
    AppError::status(400, msg)
}

/// The request guard: Host header, cross-site requests, token.
fn guard(st: &AppState, parts: &Parts, path: &str, q: &Query) -> Option<Resp> {
    let host = parts.headers.get("host").and_then(|v| v.to_str().ok()).unwrap_or("");
    let host = RE_PORT.replace(host, "").to_lowercase();
    if LOOPBACK.contains(&st.host.as_str()) && !LOOPBACK.contains(&host.as_str()) {
        return Some(resp::text(403, "Forbidden host"));
    }
    if parts.headers.get("sec-fetch-site").and_then(|v| v.to_str().ok()) == Some("cross-site") {
        return Some(resp::text(403, "Cross-site requests are not allowed"));
    }
    let needs = if path.starts_with("/api/") { path != "/api/boot" } else { RE_GUARDED.is_match(path) };
    if needs {
        let t = parts.headers.get("x-token").and_then(|v| v.to_str().ok()).filter(|s| !s.is_empty()).or_else(|| q.get("t"));
        if !t.is_some_and(|t| ct_eq(t, &st.token)) {
            return Some(resp::json(401, &json!({ "error": "Not authorized. Reload the page." })));
        }
    }
    None
}

pub async fn handle(st: Arc<AppState>, req: Request<Body>) -> Resp {
    let (parts, body) = req.into_parts();
    let path = parts.uri.path().to_string();
    let q = Query::parse(parts.uri.query());
    if let Some(r) = guard(&st, &parts, &path, &q) {
        return r;
    }
    match route(&st, &parts, &path, &q, body).await {
        Ok(r) => r,
        Err(e) => resp::fail(&e, None),
    }
}

async fn read_body(body: Body, limit: usize) -> Res<Bytes> {
    axum::body::to_bytes(body, limit).await.map_err(|_| AppError::status(413, "Request too large"))
}

async fn read_json(body: Body) -> Res<Value> {
    let b = read_body(body, 5 * 1024 * 1024).await?;
    if b.is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_slice(&b).map_err(|_| bad("Bad request body"))
}

fn str_arg(v: &Value, key: &str) -> String {
    match v.get(key) {
        Some(Value::String(s)) => s.clone(),
        _ => String::new(),
    }
}

// ---------------------------------------------------------------- sources

enum Link {
    Xtream(Xtream),
    M3u(String),
}

/// Recognises "get.php?username=..&password=.." style provider links.
fn parse_link(link: &str) -> Res<Link> {
    let u = Url::parse(js_trim(link)).map_err(|_| bad("That is not a valid link"))?;
    if u.scheme() != "http" && u.scheme() != "https" {
        return Err(bad("Links must start with http:// or https://"));
    }
    let pair = |k: &str| u.query_pairs().find(|(a, _)| a == k).map(|(_, v)| v.into_owned()).unwrap_or_default();
    let (user, pass) = (pair("username"), pair("password"));
    if !user.is_empty() && !pass.is_empty() && u.path().to_lowercase().ends_with(".php") {
        let p = RE_PHP.replace(u.path(), "");
        let p = p.trim_end_matches('/');
        return Ok(Link::Xtream(Xtream { base: format!("{}{}", u.origin().ascii_serialization(), p), user, pass }));
    }
    Ok(Link::M3u(u.to_string()))
}

pub(crate) fn hostname(u: &str) -> String {
    Url::parse(u).ok().and_then(|u| u.host_str().map(|h| h.to_string())).unwrap_or_default()
}

fn add_source(b: &Value) -> Res<Source> {
    let mut src =
        Source { id: String::new(), kind: String::new(), name: String::new(), xtream: None, url: None, epg_url: None, extra: Map::new() };
    if truthy(get(b, "host")) {
        let h = js_string(get(b, "host"));
        let host = if RE_HTTP.is_match(&h) { h } else { format!("http://{h}") };
        if !truthy(get(b, "user")) || !truthy(get(b, "pass")) {
            return Err(bad("Enter the username and password"));
        }
        let base = Url::parse(&host).map_err(|_| AppError::new("Invalid URL"))?.origin().ascii_serialization();
        src.kind = "xtream".into();
        src.xtream = Some(Xtream { base, user: js_string(get(b, "user")), pass: js_string(get(b, "pass")) });
    } else {
        match parse_link(&js_string_opt(get_opt(b, "link")))? {
            Link::Xtream(x) => {
                src.kind = "xtream".into();
                src.xtream = Some(x);
            }
            Link::M3u(u) => {
                src.kind = "m3u".into();
                src.url = Some(u);
            }
        }
    }
    src.id = new_id();
    let name: String = js_trim(&str_or_empty(get_opt(b, "name"))).chars().take(60).collect();
    src.name = if !name.is_empty() {
        name
    } else if let Some(x) = &src.xtream {
        hostname(&x.base)
    } else {
        hostname(src.url.as_deref().unwrap_or(""))
    };
    if truthy(get(b, "epgUrl")) {
        let raw = js_string(get(b, "epgUrl"));
        src.epg_url = Some(match parse_link(&raw)? {
            Link::M3u(u) => u,
            Link::Xtream(_) => raw,
        });
    }
    Ok(src)
}

async fn verify(st: &Arc<AppState>, src: &Source) -> Res<()> {
    if src.kind == "xtream" {
        st.catalog.account(src).await?;
    } else {
        st.catalog.get_type(src, "m3u").await?;
    }
    Ok(())
}

async fn add_file_source(st: &Arc<AppState>, q: &Query, body: Body) -> Res<Resp> {
    let id = new_id();
    let path = st.store.data.join("lists").join(format!("{id}.m3u"));
    let mut file = tokio::fs::File::create(&path).await?;
    let mut head: Vec<u8> = Vec::with_capacity(2000);
    let mut total = 0usize;
    let mut stream = body.into_data_stream();
    let mut failed: Option<AppError> = None;
    while let Some(chunk) = stream.next().await {
        let c = match chunk {
            Ok(c) => c,
            Err(_) => {
                failed = Some(bad("Bad request body"));
                break;
            }
        };
        total += c.len();
        if total > 200 * 1024 * 1024 {
            failed = Some(AppError::status(413, "Request too large"));
            break;
        }
        if head.len() < 2000 {
            let take = (2000 - head.len()).min(c.len());
            head.extend_from_slice(&c[..take]);
        }
        file.write_all(&c).await?;
    }
    file.flush().await?;
    drop(file);
    if let Some(e) = failed {
        let _ = tokio::fs::remove_file(&path).await;
        return Err(e);
    }
    if !String::from_utf8_lossy(&head).contains("#EXTM3U") {
        let _ = tokio::fs::remove_file(&path).await;
        return Ok(resp::fail(&AppError::new("That file is not an M3U playlist"), Some(400)));
    }
    let name: String = RE_M3U_EXT.replace(q.get("name").filter(|s| !s.is_empty()).unwrap_or("Playlist"), "").chars().take(60).collect();
    let src = Source { id, kind: "file".into(), name, xtream: None, url: None, epg_url: None, extra: Map::new() };
    if let Err(e) = verify(st, &src).await {
        let _ = tokio::fs::remove_file(&path).await;
        return Ok(resp::fail(&e, Some(400)));
    }
    let out = src.public();
    {
        let mut db = st.store.db();
        db.active = Some(src.id.clone());
        db.sources.push(src);
    }
    st.store.save();
    Ok(resp::json(200, &json!({ "source": out })))
}

// ---------------------------------------------------------------- share helpers

fn share_out(st: &AppState, s: &Session) -> Value {
    let mut v = st.share.info(s);
    let origin = s.origin().or_else(|| st.tunnel.url());
    let base = format!("{}/v/{}", st.share.local_base(), s.key);
    if let Some(o) = v.as_object_mut() {
        o.insert("link".into(), origin.map(|o| Value::String(format!("{o}/v/{}", s.key))).unwrap_or(Value::Null));
        o.insert("localLink".into(), Value::String(base.clone()));
        o.insert(
            "watchUrl".into(),
            Value::String(format!("{base}{}", if s.ts { "/live.ts".to_string() } else { format!("/index.m3u8?v=owner-{}", &s.key[..8]) })),
        );
    }
    v
}

// ---------------------------------------------------------------- the router

fn bool_q(q: &Query, k: &str) -> bool {
    q.get(k) == Some("1")
}

fn pin_error(r: &crate::store::PinCheck, wrong: &str) -> AppError {
    match r.wait {
        Some(w) => AppError::status(403, format!("Too many tries. Wait {w} seconds.")),
        None => AppError::status(403, wrong),
    }
}

async fn route(st: &Arc<AppState>, parts: &Parts, path: &str, q: &Query, body: Body) -> Res<Resp> {
    if path.starts_with("/api/") {
        return api(st, parts, path, q, body).await;
    }
    let token = st.token.as_str();
    if path == "/p" {
        let target = unb64u(q.get("u").unwrap_or(""));
        return Ok(crate::proxy::proxy_to(&target, &parts.headers, token, &[]).await);
    }
    if let Some(m) = RE_STREAM.captures(path) {
        let src = st.store.source(&m[1])?;
        let id = decode_uri_component(&m[3])?;
        let target = st.catalog.stream_url(&src, &m[2], &id, q.get("fmt"), q.get("ext")).await?;
        return Ok(crate::proxy::proxy_to(&target, &parts.headers, token, &[]).await);
    }
    if let Some(rest) = path.strip_prefix("/rec/").filter(|r| !r.is_empty()) {
        return Ok(st.rec.serve(&parts.headers, &decode_uri_component(rest)?).await);
    }
    serve_static(path)
}

/// Static files from the embedded `web/` folder.
fn serve_static(path: &str) -> Res<Resp> {
    let decoded = decode_uri_component(path)?;
    let mut segs: Vec<&str> = Vec::new();
    for s in decoded.split(['/', '\\']) {
        match s {
            "" | "." => {}
            ".." => {
                if segs.pop().is_none() {
                    return Ok(resp::text(403, "Forbidden"));
                }
            }
            s => segs.push(s),
        }
    }
    let rel = if segs.is_empty() { "index.html".to_string() } else { segs.join("/") };
    Ok(match Web::get(&rel) {
        None => resp::text(404, "Not found"),
        Some(f) => {
            let bytes = match f.data {
                Cow::Borrowed(b) => Bytes::from_static(b),
                Cow::Owned(v) => Bytes::from(v),
            };
            let mut r = Resp::new(Body::from(bytes));
            resp::set(&mut r, "content-type", assets::mime_for(&rel));
            resp::set(&mut r, "cache-control", "no-cache");
            r
        }
    })
}

async fn api(st: &Arc<AppState>, parts: &Parts, p: &str, q: &Query, body: Body) -> Res<Resp> {
    let mut body = Some(body);
    let m = parts.method.as_str();
    let src_of = |id: Option<&str>| st.store.source(id.unwrap_or(""));
    let ok = || Ok(resp::json(200, &json!({ "ok": true })));

    if p == "/api/boot" {
        return Ok(resp::json(200, &json!({ "token": st.token, "pin": st.store.has_pin(), "version": "1.1.0" })));
    }

    if p == "/api/sources" {
        if m == "GET" {
            let db = st.store.db();
            let list: Vec<Value> = db.sources.iter().map(|s| s.public()).collect();
            return Ok(resp::json(200, &json!({ "sources": list, "active": db.active })));
        }
        if m == "POST" {
            let src = add_source(&read_json(body.take().unwrap_or_else(Body::empty)).await?)?;
            if let Err(e) = verify(st, &src).await {
                return Ok(resp::fail(&e, Some(400)));
            }
            let out = src.public();
            {
                let mut db = st.store.db();
                db.active = Some(src.id.clone());
                db.sources.push(src);
            }
            st.store.save();
            return Ok(resp::json(200, &json!({ "source": out })));
        }
    }
    if p == "/api/sources/file" && m == "POST" {
        return add_file_source(st, q, body.take().unwrap_or_else(Body::empty)).await;
    }
    if let Some(mm) = RE_SRC.captures(p) {
        let src = st.store.source(&mm[1])?;
        let refresh = mm.get(2).is_some();
        if refresh && m == "POST" {
            st.catalog.forget(&src);
            st.epg.forget(&src.id);
            return ok();
        }
        if m == "PATCH" {
            let b = read_json(body.take().unwrap_or_else(Body::empty)).await?;
            let out = {
                let mut db = st.store.db();
                let Some(s) = db.sources.iter_mut().find(|x| x.id == src.id) else { return Err(AppError::status(404, "Unknown source")) };
                if let Some(Value::String(n)) = b.get("name") {
                    if !js_trim(n).is_empty() {
                        s.name = js_trim(n).chars().take(60).collect();
                    }
                }
                if let Some(Value::String(u)) = b.get("epgUrl") {
                    if !js_trim(u).is_empty() {
                        s.epg_url = Some(js_trim(u).to_string());
                    } else {
                        s.epg_url = None;
                    }
                    st.epg.forget(&s.id);
                }
                s.public()
            };
            st.store.save();
            return Ok(resp::json(200, &json!({ "source": out })));
        }
        if m == "DELETE" {
            st.catalog.forget(&src);
            let active = {
                let mut db = st.store.db();
                db.sources.retain(|x| x.id != src.id);
                if db.active.as_deref() == Some(&src.id) {
                    db.active = db.sources.first().map(|s| s.id.clone());
                }
                db.active.clone()
            };
            if src.kind == "file" {
                let _ = std::fs::remove_file(st.store.data.join("lists").join(format!("{}.m3u", src.id)));
            }
            st.store.save();
            return Ok(resp::json(200, &json!({ "ok": true, "active": active })));
        }
    }
    if p == "/api/active" && m == "POST" {
        let b = read_json(body.take().unwrap_or_else(Body::empty)).await?;
        let id = str_arg(&b, "id");
        st.store.source(&id)?;
        st.store.db().active = Some(id);
        st.store.save();
        return ok();
    }

    if p == "/api/account" {
        return Ok(resp::json(200, &st.catalog.account(&src_of(q.get("src"))?).await?));
    }
    if p == "/api/catalog" {
        let src = src_of(q.get("src"))?;
        let bytes = st.catalog.public_type(&src, q.get("type").unwrap_or("null")).await?;
        return Ok(resp::json_bytes(200, bytes));
    }
    if p == "/api/detail" {
        let src = src_of(q.get("src"))?;
        return Ok(resp::json(200, &st.catalog.detail(&src, q.get("type").unwrap_or("null"), q.get("id").unwrap_or("null")).await?));
    }
    if p == "/api/link" {
        let src = src_of(q.get("src"))?;
        let url =
            st.catalog.stream_url(&src, q.get("type").unwrap_or("null"), q.get("id").unwrap_or("null"), q.get("fmt"), q.get("ext")).await?;
        return Ok(resp::json(200, &json!({ "url": url })));
    }

    if p == "/api/epg" {
        let src = src_of(q.get("src"))?;
        let ids: Vec<String> = q.get("ids").unwrap_or("").split('|').filter(|s| !s.is_empty()).take(400).map(|s| s.to_string()).collect();
        let now = now_ms() as i64;
        let num_or = |k: &str, d: i64| {
            let n = q.get(k).map_or(0.0, number_from_str);
            if n.is_finite() && n != 0.0 {
                n as i64
            } else {
                d
            }
        };
        let (from, to) = (num_or("from", now - 3_600_000), num_or("to", now + 6 * 3_600_000));
        return Ok(resp::json(200, &st.epg.query(&src, &ids, from, to, q.get("desc") == Some("1"))));
    }
    if p == "/api/epg/short" {
        let src = src_of(q.get("src"))?;
        let list = st.epg.short(&src, q.get("id").unwrap_or("null")).await?;
        return Ok(resp::json(200, &json!({ "list": list })));
    }

    if p == "/api/state" {
        if m == "GET" {
            let v = st.store.db().state.clone();
            return Ok(resp::json(200, &if truthy(&v) { v } else { json!({}) }));
        }
        if m == "PUT" || m == "POST" {
            let b = read_json(body.take().unwrap_or_else(Body::empty)).await?;
            st.store.db().state = b;
            st.store.save();
            return ok();
        }
    }

    if p == "/api/pin" {
        if m == "GET" {
            return Ok(resp::json(200, &json!({ "set": st.store.has_pin() })));
        }
        if m == "POST" {
            let b = read_json(body.take().unwrap_or_else(Body::empty)).await?;
            let pin = match get_opt(&b, "pin") {
                Some(v) if truthy(v) => js_string(v),
                _ => String::new(),
            };
            let action = str_arg(&b, "action");
            if action == "verify" {
                let r = st.store.check_pin(&pin);
                return Ok(if r.ok {
                    resp::json(200, &json!({ "ok": true }))
                } else {
                    let code = if r.wait.is_some() { 429 } else { 403 };
                    let msg = match r.wait {
                        Some(w) => format!("Too many tries. Wait {w} seconds."),
                        None => "That PIN is not correct.".to_string(),
                    };
                    resp::json(code, &json!({ "error": msg }))
                });
            }
            if action == "set" {
                if !RE_PIN.is_match(&pin) {
                    return Err(bad("The PIN must be 4 digits"));
                }
                if st.store.has_pin() {
                    let old = match get_opt(&b, "old") {
                        Some(v) if truthy(v) => js_string(v),
                        _ => String::new(),
                    };
                    let r = st.store.check_pin(&old);
                    if !r.ok {
                        return Ok(resp::fail(&pin_error(&r, "The current PIN is not correct."), Some(403)));
                    }
                }
                st.store.set_pin(&pin)?;
                return ok();
            }
            if action == "clear" {
                let r = st.store.check_pin(&pin);
                if !r.ok {
                    return Ok(resp::fail(&pin_error(&r, "That PIN is not correct."), Some(403)));
                }
                st.store.clear_pin();
                return ok();
            }
        }
    }

    if p == "/api/cast/devices" {
        let manual = q.get("manual").filter(|s| !s.is_empty()).map(|s| s.to_string());
        return Ok(resp::json(200, &json!({ "devices": st.cast.list(bool_q(q, "refresh"), manual).await? })));
    }
    if p == "/api/cast/status" {
        let dev = st.cast.get(q.get("device").unwrap_or(""))?;
        return Ok(resp::json(200, &st.cast.status(&dev).await));
    }
    if p == "/api/cast/now" {
        let casts: Vec<Value> = st.cast.casts().iter().filter(|c| !c.ended).map(CastInfo::public).collect();
        return Ok(resp::json(200, &json!({ "casts": casts })));
    }
    if p == "/api/cast/play" && m == "POST" {
        let b = read_json(body.take().unwrap_or_else(Body::empty)).await?;
        let dev = st.cast.get(&str_arg(&b, "device"))?;
        let src = src_of(Some(&str_arg(&b, "src")))?;
        let resume = {
            let n = to_number_opt(get_opt(&b, "resume"));
            if n.is_finite() {
                n
            } else {
                0.0
            }
        };
        let ty = js_string_opt(get_opt(&b, "type"));
        let id = js_string_opt(get_opt(&b, "id"));
        // An episode goes by its series too; "" when the page does not say which.
        let item = if ty == "series" { get_opt(&b, "series").filter(|v| truthy(v)).map(js_string).unwrap_or_default() } else { id.clone() };
        let args = PlayArgs {
            ty,
            id,
            ext: get_opt(&b, "ext").filter(|v| truthy(v)).map(js_string),
            title: get_opt(&b, "title").filter(|v| truthy(v)).map(js_string),
            resume,
            item,
            phone: false,
            recent: None,
        };
        let r = st.cast.play(dev, &src, args).await?;
        let mut out = json!({ "ok": true });
        if let (Some(o), Some(r)) = (out.as_object_mut(), r.as_object()) {
            for (k, v) in r {
                o.insert(k.clone(), v.clone());
            }
        }
        return Ok(resp::json(200, &out));
    }
    if p == "/api/cast/control" && m == "POST" {
        let b = read_json(body.take().unwrap_or_else(Body::empty)).await?;
        let dev = st.cast.get(&str_arg(&b, "device"))?;
        // Which cast the page means, so that it cannot act on a newer one: the phone's, say.
        let meant = get_opt(&b, "cast").filter(|v| truthy(v)).map(js_string);
        if !st.cast.control(&dev, &str_arg(&b, "action"), meant.as_deref()).await? {
            return Ok(resp::json(200, &json!({ "ok": true, "stale": true })));
        }
        return ok();
    }

    if p == "/api/remote" {
        if m == "GET" {
            return Ok(resp::json(200, &st.remote.status().await));
        }
        if m == "POST" {
            let b = read_json(body.take().unwrap_or_else(Body::empty)).await?;
            st.remote.switch(st, b.get("on") == Some(&Value::Bool(true))).await?;
            return Ok(resp::json(200, &st.remote.status().await));
        }
    }
    if p == "/api/remote/reset" && m == "POST" {
        st.remote.reset()?;
        return Ok(resp::json(200, &st.remote.status().await));
    }

    if p == "/api/share" && m == "GET" {
        let list: Vec<Value> = st.share.all().iter().map(|s| share_out(st, s)).collect();
        return Ok(resp::json(200, &json!({ "sessions": list, "tunnel": st.tunnel.status() })));
    }
    if p == "/api/share" && m == "POST" {
        let b = read_json(body.take().unwrap_or_else(Body::empty)).await?;
        let source = src_of(Some(&str_arg(&b, "src")))?;
        match get_opt(&b, "id") {
            None | Some(Value::Null) => return Err(bad("Pick a channel first")),
            Some(Value::String(s)) if s.is_empty() => return Err(bad("Pick a channel first")),
            _ => {}
        }
        let via = str_arg(&b, "via");
        let mut origin: Option<String> = None;
        let mut note: Option<String> = None;
        if via == "custom" {
            let o = Url::parse(&js_string(get(&b, "base"))).ok().filter(|u| u.scheme() == "http" || u.scheme() == "https");
            match o {
                Some(u) => origin = Some(u.origin().ascii_serialization()),
                None => return Err(bad("Type the full address of your own tunnel, for example https://my-tv.example.com")),
            }
        }
        if via == "cloudflare" && !st.tunnel.available() {
            return Ok(resp::json(
                200,
                &json!({ "session": null, "needsInstall": true, "tunnel": st.tunnel.status(), "note": "cloudflared is not installed" }),
            ));
        }
        let s = st
            .share
            .create(CreateArgs {
                source,
                id: get(&b, "id").clone(),
                title: get_opt(&b, "title").cloned(),
                max: get_opt(&b, "max").cloned(),
                minutes: get_opt(&b, "minutes").cloned(),
            })
            .await?;
        if let Some(o) = origin {
            s.set_origin(o);
        } else if via != "local" {
            if let Err(e) = st.tunnel.start(st.share.port()).await {
                note = Some(e.message);
            }
        }
        return Ok(resp::json(200, &json!({ "session": share_out(st, &s), "tunnel": st.tunnel.status(), "note": note })));
    }
    if p == "/api/share/update" && m == "POST" {
        let b = read_json(body.take().unwrap_or_else(Body::empty)).await?;
        let s = st.share.update(&str_arg(&b, "key"), get_opt(&b, "max"), get_opt(&b, "minutes"))?;
        return Ok(resp::json(200, &json!({ "session": share_out(st, &s) })));
    }
    if p == "/api/share/stopall" && m == "POST" {
        st.share.stop_all();
        return ok();
    }
    if p == "/api/share/stop" && m == "POST" {
        let b = read_json(body.take().unwrap_or_else(Body::empty)).await?;
        return Ok(resp::json(200, &json!({ "ok": st.share.stop(&str_arg(&b, "key")) })));
    }

    if p == "/api/rec" {
        if m == "GET" {
            return Ok(resp::json(200, &st.rec.list()?));
        }
        if m == "DELETE" {
            st.rec.remove(q.get("file").unwrap_or(""))?;
            return ok();
        }
    }
    if p == "/api/rec/start" && m == "POST" {
        let b = read_json(body.take().unwrap_or_else(Body::empty)).await?;
        let src = src_of(Some(&str_arg(&b, "src")))?;
        let url = st.catalog.stream_url(&src, "live", &js_string_opt(get_opt(&b, "id")), Some("ts"), None).await?;
        let name = match get_opt(&b, "name") {
            Some(v) if truthy(v) => js_string(v),
            _ => "Channel".to_string(),
        };
        return Ok(resp::json(200, &st.rec.start(url, name)));
    }
    if p == "/api/rec/stop" && m == "POST" {
        let b = read_json(body.take().unwrap_or_else(Body::empty)).await?;
        return Ok(resp::json(200, &json!({ "ok": st.rec.stop(&str_arg(&b, "id")) })));
    }

    Ok(resp::json(404, &json!({ "error": "Not found" })))
}
