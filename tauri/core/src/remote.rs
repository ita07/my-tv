//! The phone remote: a listener of its own (port 8790), off until switched on. It gives devices on the home network
//! one page, and with the key a short list of commands. Nothing else of the app is on it.
use crate::assets::REMOTE_HTML;
use crate::cast::{is_private, lan_ifaces, PlayArgs};
use crate::error::{AppError, Res};
use crate::js::{decode_uri_component, js_string, str_of, Query};
use crate::remotelist::{self, Chosen};
use crate::resp::{self, Resp};
use crate::routes::{ct_eq, hostname, AppState};
use crate::store::{lock, random_hex, Db, Source};
use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{Method, Request};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, SocketAddrV4, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use url::Url;

/// Longest request body accepted.
const MAX_BODY: usize = 4 * 1024;

/// For an error whose own words the phone is not given.
const NOT_DONE: &str = "That did not work. Look on the PC.";

const PAGE_CSP: &str = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; \
    img-src http: https: data:; connect-src 'self'; base-uri 'none'; form-action 'none'";

/// What `remote.json` holds.
#[derive(Clone, Default, Serialize, Deserialize)]
struct Saved {
    #[serde(default)]
    on: bool,
    #[serde(default)]
    key: String,
}

pub struct Remote {
    file: PathBuf,
    saved: Mutex<Saved>,
    /// The port and the accept task while listening. Holding it also makes switching happen one at a time.
    listener: tokio::sync::Mutex<Option<(u16, JoinHandle<()>)>>,
}

impl Remote {
    pub fn new(data_dir: &Path) -> Arc<Remote> {
        let file = data_dir.join("remote.json");
        let saved = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Arc::new(Remote { file, saved: Mutex::new(saved), listener: tokio::sync::Mutex::new(None) })
    }

    /// Switches it on or off, and remembers that for the next start.
    pub async fn switch(&self, st: &Arc<AppState>, on: bool) -> Res<()> {
        let mut listener = self.listener.lock().await;
        if !on {
            if let Some((_, task)) = listener.take() {
                task.abort();
                // until it has ended, the port is still taken
                let _ = task.await;
            }
        } else if listener.is_none() {
            *listener = Some(listen(st.clone()).await?);
        }
        self.update(|s| {
            s.on = on;
            if on && s.key.is_empty() {
                s.key = random_hex(16);
            }
        })
    }

    /// At start-up: listens if it was left on. When that fails, the app starts without it.
    pub async fn resume(&self, st: &Arc<AppState>) {
        if self.saved().on {
            if let Err(e) = self.switch(st, true).await {
                eprintln!("[error] The phone remote could not start: {e}");
            }
        }
    }

    /// A new key: every phone has to scan the code again.
    pub fn reset(&self) -> Res<()> {
        self.update(|s| s.key = random_hex(16))
    }

    /// What the PC page shows: the switch, and where the phone finds the remote.
    pub async fn status(&self) -> Value {
        let port = self.listener.lock().await.as_ref().map(|l| l.0);
        let Saved { on, key } = self.saved();
        let mut urls: Vec<String> = match port {
            Some(port) if on => addresses().into_iter().map(|ip| format!("http://{ip}:{port}/#{key}")).collect(),
            _ => Vec::new(),
        };
        let url = (!urls.is_empty()).then(|| urls.remove(0));
        let error = match (on, port, &url) {
            (false, ..) | (_, _, Some(_)) => None,
            (true, None, None) => Some("The phone remote could not start. Turn it off and on again."),
            (true, Some(_), None) => Some("Connect this PC to a network."),
        };
        json!({ "on": on, "url": url, "others": urls, "qr": url.as_deref().and_then(qr_svg), "error": error })
    }

    fn saved(&self) -> Saved {
        lock(&self.saved).clone()
    }

    /// Changes the settings and writes them, through a temporary file so that half a file is never left. The change
    /// takes effect even when writing fails.
    fn update(&self, change: impl FnOnce(&mut Saved)) -> Res<()> {
        let mut saved = lock(&self.saved);
        change(&mut saved);
        let tmp = self.file.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec(&*saved)?)?;
        std::fs::rename(&tmp, &self.file)?;
        Ok(())
    }
}

/// Listens on every adapter; answers with the port and the accept task.
async fn listen(st: Arc<AppState>) -> Res<(u16, JoinHandle<()>)> {
    let preferred = std::env::var("REMOTE_PORT").ok().and_then(|p| p.trim().parse::<u16>().ok()).filter(|p| *p != 0).unwrap_or(8790);
    let listener = match TcpListener::bind(("0.0.0.0", preferred)).await {
        Ok(l) => l,
        Err(_) => TcpListener::bind(("0.0.0.0", 0)).await?,
    };
    let port = listener.local_addr()?.port();
    let app = axum::Router::new().fallback(move |ConnectInfo(peer): ConnectInfo<SocketAddr>, req: Request<Body>| {
        let st = st.clone();
        async move {
            resp::with(
                handle(&st, peer.ip(), req).await,
                &[("x-content-type-options", "nosniff"), ("referrer-policy", "no-referrer"), ("x-robots-tag", "noindex, nofollow")],
            )
        }
    });
    let task = tokio::spawn(async move {
        let _ = axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).await;
    });
    Ok((port, task))
}

/// Why a request is turned away, if it is: switched off (404), not from a private network address or not addressed to
/// one (403), or without the key (401). `Host` must be the address itself, so that a tunnel or a rebound DNS name
/// pointed at this port gets nowhere.
fn refusal(on: bool, peer: IpAddr, host: &str, path: &str, key_ok: bool) -> Option<u16> {
    let host = host.parse::<SocketAddrV4>().map(|a| *a.ip()).or_else(|_| host.parse::<Ipv4Addr>());
    if !on {
        Some(404)
    } else if !is_private(peer) || !host.is_ok_and(|ip| is_private(ip.into())) {
        Some(403)
    } else if !key_ok && path != "/" {
        Some(401)
    } else {
        None
    }
}

async fn handle(st: &Arc<AppState>, peer: IpAddr, req: Request<Body>) -> Resp {
    let (parts, body) = req.into_parts();
    let path = parts.uri.path();
    let header = |name: &str| parts.headers.get(name).and_then(|v| v.to_str().ok()).unwrap_or("");
    let turned_away = || {
        let Saved { on, key } = st.remote.saved();
        let key_ok = !key.is_empty() && ct_eq(header("x-key"), &key);
        refusal(on, peer, header("host"), path, key_ok).map(|code| match code {
            401 => error(code, "Scan the code on the PC again."),
            403 => error(code, "Forbidden"),
            _ => error(code, "Not found"),
        })
    };
    if let Some(no) = turned_away() {
        return no;
    }
    if parts.method != Method::GET && parts.method != Method::POST {
        return error(405, "Method not allowed");
    }
    let Ok(body) = axum::body::to_bytes(body, MAX_BODY).await else {
        return error(413, "Request too large");
    };
    // Again: the switch or the key may have changed while the body was on its way.
    if let Some(no) = turned_away() {
        return no;
    }
    let query = Query::parse(parts.uri.query());
    match (parts.method.as_str(), path) {
        ("GET", "/") => page(),
        ("GET", "/api/hello") => hello(st),
        ("GET", "/api/favorites" | "/api/recent" | "/api/search" | "/api/series") => {
            answer(list(st, path, &query).await, "The list could not be loaded. Look on the PC.")
        }
        ("GET", "/api/tvs") => answer(tvs(st, query.get("refresh") == Some("1")).await, NOT_DONE),
        ("GET", "/api/now") => answer(now(st, query.get("tv").unwrap_or("")).await, NOT_DONE),
        ("POST", "/api/play" | "/api/control") => {
            let asked: Value = serde_json::from_slice(&body).unwrap_or_default();
            let done = if path == "/api/play" { play(st, &asked).await } else { control(st, &asked).await };
            answer(done.map(|()| json!({ "ok": true })), NOT_DONE)
        }
        _ => error(404, "Not found"),
    }
}

/// One of the lists the phone browses.
async fn list(st: &AppState, path: &str, q: &Query) -> Res<Value> {
    let view = remotelist::view(&st.store)?;
    match path {
        "/api/favorites" => remotelist::favorites(&st.catalog, &view).await,
        "/api/recent" => remotelist::recent(&st.catalog, &view).await,
        "/api/search" => remotelist::search(&st.catalog, &view, q.get("q").unwrap_or("")).await,
        _ => remotelist::series(&st.catalog, &view, q.get("id").unwrap_or("")).await,
    }
}

/// The TVs that are known or that a search finds. The phone cannot add one by its address.
async fn tvs(st: &AppState, refresh: bool) -> Res<Value> {
    let found = st.cast.list(refresh, None).await?;
    let public = |d: &Value| json!({ "id": d["id"], "name": d["name"] });
    Ok(json!({ "tvs": found.as_array().into_iter().flatten().map(public).collect::<Vec<_>>() }))
}

/// What My TV has on a TV, whoever started it. Asking does not count towards the TV having stopped by itself. What is
/// locked with the PIN is not named and not offered again; its state and place are given, so that it can be stopped.
async fn now(st: &AppState, tv: &str) -> Res<Value> {
    let dev = st.cast.get(tv)?;
    let said = st.cast.peek(&dev).await;
    let cast = st.cast.cast_on(&dev.id);
    let withheld = cast.as_ref().is_some_and(|c| remotelist::withheld(&st.store, &st.catalog, &c.src, &c.ty, &c.item));
    let title = match &cast {
        Some(_) if withheld => "Playing from the PC",
        Some(c) => &c.title,
        None => "",
    };
    let again = !withheld && cast.as_ref().is_some_and(|c| !c.item.is_empty() && active(&st.store.db()).is_some_and(|s| s.id == c.src));
    Ok(json!({
        "state": said["state"],
        "title": title,
        "live": cast.as_ref().is_some_and(|c| c.ty == "live"),
        "position": said["position"],
        "duration": said["duration"],
        "again": again,
    }))
}

/// Casts what the phone picked from a list, or what is on that TV once more. The phone sends ids only.
async fn play(st: &AppState, asked: &Value) -> Res<()> {
    let text = |key: &str| str_of(asked.get(key));
    let yes = |key: &str| asked.get(key) == Some(&Value::Bool(true));
    let dev = st.cast.get(&text("tv"))?;
    let view = remotelist::view(&st.store)?;
    let changed = || AppError::status(409, "The playlist changed on the PC.");
    let (chosen, resume) = if yes("again") {
        let was = st.cast.cast_on(&dev.id).ok_or_else(nothing_of_ours)?;
        if was.src != view.src.id {
            return Err(changed());
        }
        // Found anew, so that what has been locked since cannot be played.
        let chosen = remotelist::choose(&st.catalog, &view, &was.ty, &was.item, Some(&was.id)).await?;
        let at_the_end = was.duration > 0 && was.position + 30 >= was.duration;
        (chosen, if at_the_end { 0.0 } else { was.position as f64 })
    } else {
        // The same ids mean other things in another playlist.
        if text("playlist") != view.src.id {
            return Err(changed());
        }
        let episode = asked.get("episode").map(js_string);
        let chosen = remotelist::choose(&st.catalog, &view, &text("type"), &text("id"), episode.as_deref()).await?;
        let resume = if yes("startOver") { 0.0 } else { chosen.saved };
        (chosen, resume)
    };
    let Chosen { ty, id, item, ext, title, recent, .. } = chosen;
    let args = PlayArgs { ty, id, ext, title: Some(title), resume, item, phone: true, recent };
    st.cast.play(dev, &view.src, args).await.map(|_| ())
}

/// Pause, resume or stop, only while My TV has something on that TV: the phone cannot stop anything else.
async fn control(st: &AppState, asked: &Value) -> Res<()> {
    let dev = st.cast.get(&str_of(asked.get("tv")))?;
    if st.cast.cast_on(&dev.id).filter(|c| !c.ended).is_none() {
        return Err(nothing_of_ours());
    }
    st.cast.control(&dev, &str_of(asked.get("action")), None).await.map(|_| ())
}

fn nothing_of_ours() -> AppError {
    AppError::status(409, "Nothing from My TV is playing on that TV.")
}

/// What was asked for, or why there is none. Only My TV's own errors and what the TV did are passed on as they are
/// (both carry a status): others can name the provider's address or a folder on the PC, and the provider's 401 would
/// read as "scan the code again". For those the phone gets `otherwise`.
fn answer(result: Res<Value>, otherwise: &str) -> Resp {
    match result {
        Ok(v) => resp::json(200, &v),
        Err(e) if e.status.is_some() && !e.http => resp::fail(&e, None),
        Err(_) => error(502, otherwise),
    }
}

fn error(code: u16, message: &str) -> Resp {
    resp::json(code, &json!({ "error": message }))
}

fn page() -> Resp {
    resp::with(resp::text(200, REMOTE_HTML), &[("content-type", "text/html; charset=utf-8"), ("content-security-policy", PAGE_CSP)])
}

fn hello(st: &AppState) -> Resp {
    let source = active(&st.store.db()).cloned();
    resp::json(200, &json!({ "playlist": source.as_ref().map(|s| &s.id), "name": source.as_ref().map_or("", shown_name) }))
}

/// The playlist the phone works with: the active one, or the first when none is marked active.
pub(crate) fn active(db: &Db) -> Option<&Source> {
    db.sources.iter().find(|s| db.active.as_deref() == Some(s.id.as_str())).or_else(|| db.sources.first())
}

/// Its name for the phone, or "Playlist" when the name may give the provider away: an uploaded file is named after the
/// file, which providers often call after the account, and any other name may hold the host or the login.
fn shown_name(s: &Source) -> &str {
    if s.kind == "file" || gives_away(s) {
        "Playlist"
    } else {
        &s.name
    }
}

/// Whether the name holds the provider's host, username or password, in any capitals.
fn gives_away(s: &Source) -> bool {
    let name = s.name.to_lowercase();
    let address = s.xtream.as_ref().map(|x| x.base.as_str()).or(s.url.as_deref()).unwrap_or("");
    let host = hostname(address).to_lowercase();
    (!host.is_empty() && name.contains(&host)) || logins(s).iter().any(|secret| mentions(&name, &secret.to_lowercase()))
}

/// A playlist's usernames and passwords: an Xtream account's, or those its link gives as `username`/`user` and
/// `password`/`pass` or before the host.
pub(crate) fn logins(s: &Source) -> Vec<String> {
    if let Some(x) = &s.xtream {
        return vec![x.user.clone(), x.pass.clone()];
    }
    let Some(link) = s.url.as_deref().and_then(|u| Url::parse(u).ok()) else { return Vec::new() };
    let query = link.query_pairs().filter(|(k, _)| matches!(&**k, "username" | "password" | "user" | "pass")).map(|(_, v)| v.into_owned());
    let before_host = [link.username(), link.password().unwrap_or("")];
    query.chain(before_host.map(|p| decode_uri_component(p).unwrap_or_else(|_| p.to_string()))).collect()
}

/// Whether `name` holds `secret`: anywhere when it has 4 characters or more, only as a whole word when shorter.
fn mentions(name: &str, secret: &str) -> bool {
    !secret.is_empty()
        && name.match_indices(secret).any(|(at, _)| {
            secret.chars().count() >= 4
                || !(name[..at].ends_with(char::is_alphanumeric) || name[at + secret.len()..].starts_with(char::is_alphanumeric))
        })
}

/// This PC's private addresses a phone might reach it by. The adapter used for outgoing traffic comes first: virtual
/// adapters and VPNs make any other single guess unreliable.
fn addresses() -> Vec<Ipv4Addr> {
    // Connecting a UDP socket sends nothing; it only picks an adapter.
    let outgoing = UdpSocket::bind("0.0.0.0:0").and_then(|s| s.connect("192.0.2.1:9").and_then(|()| s.local_addr()));
    let outgoing = match outgoing.map(|a| a.ip()) {
        Ok(IpAddr::V4(ip)) => Some(ip),
        _ => None,
    };
    let mut found: Vec<Ipv4Addr> = Vec::new();
    for ip in outgoing.into_iter().chain(lan_ifaces().into_iter().map(|(ip, _)| ip)) {
        if is_private(ip.into()) && !ip.is_loopback() && !ip.is_link_local() && !found.contains(&ip) {
            found.push(ip);
        }
    }
    found
}

fn qr_svg(text: &str) -> Option<String> {
    let code = qrcode::QrCode::new(text).ok()?;
    Some(code.render::<qrcode::render::svg::Color>().min_dimensions(220, 220).build())
}

#[cfg(test)]
mod tests {
    use super::refusal;
    use std::net::IpAddr;
    #[test]
    fn only_private_addresses_with_the_key_get_in() {
        let lan: IpAddr = "192.168.1.20".parse().unwrap();
        let wan: IpAddr = "8.8.8.8".parse().unwrap();
        let host = "192.168.1.5:8790";
        assert_eq!(refusal(false, lan, host, "/api/hello", true), Some(404));
        assert_eq!(refusal(true, wan, host, "/api/hello", true), Some(403));
        assert_eq!(refusal(true, lan, "my-tv.example.com", "/api/hello", true), Some(403));
        assert_eq!(refusal(true, lan, "8.8.8.8", "/", true), Some(403));
        assert_eq!(refusal(true, lan, host, "/api/hello", false), Some(401));
        assert_eq!(refusal(true, lan, host, "/", false), None);
        assert_eq!(refusal(true, lan, host, "/api/hello", true), None);
    }
}
