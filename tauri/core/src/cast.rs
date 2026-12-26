//! DLNA / UPnP casting: finds TVs on the local network (SSDP), tells them to play a
//! stream (AVTransport), and serves that stream to the TV from a small separate listener that exposes only
//! what is being cast.
use crate::castfile;
use crate::castlive;
use crate::castlog::CastLog;
use crate::catalog::Catalog;
use crate::error::{AppError, Res};
use crate::js::*;
use crate::rawhttp;
use crate::resp::{self, Resp};
use crate::store::{lock, random_hex, Source};
use crate::util::{self, FetchOpts};
use axum::http::Method;
use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::{json, Value};
use sha1::{Digest, Sha1};
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, SocketAddrV4};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::{TcpListener, UdpSocket};
use tokio_util::sync::CancellationToken;
use url::Url;

static RE_LOCATION: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?im)^location:\s*(\S+)").expect("regex"));
static RE_SERVICE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?is)<service>(.*?)</service>").expect("regex"));
static RE_HTTP: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^https?://").expect("regex"));
static RE_AV: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)AVTransport").expect("regex"));
static RE_CAST_PATH: Lazy<Regex> = Lazy::new(|| Regex::new(r"^/c/([a-f0-9]+)(?:\.\w+)?$").expect("regex"));
static RE_PRIVATE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)").expect("regex"));
static RE_M3U: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)\.m3u8?($|\?)").expect("regex"));

#[derive(Debug)]
pub struct Device {
    pub id: String,
    pub name: String,
    pub model: String,
    pub maker: String,
    pub ip: String,
    pub av_type: String,
    pub av_control: String,
    pub seen: u64,
}

impl Device {
    fn public(&self) -> Value {
        json!({ "id": self.id, "name": self.name, "model": self.model, "maker": self.maker, "ip": self.ip })
    }
}

pub struct PlayArgs {
    pub ty: String,
    pub id: String,
    pub ext: Option<String>,
    pub title: Option<String>,
    pub resume: f64,
}

struct CastEntry {
    /// The provider address, the names for the log and the signal that ends the cast.
    stream: castlive::CastStream,
    device: String,
    mime: &'static str,
    live: bool,
    at: u64,
    seen: Seen,
}

/// What the TV has said about a cast since it began.
#[derive(Clone, Copy, Default)]
struct Seen {
    /// It has reported playing it, or pausing it.
    started: bool,
    /// "Stopped" answers in a row.
    stops: u32,
    /// The last place it reported and the length, in seconds (films and episodes).
    position: u64,
    duration: u64,
    /// The place it was asked to start from.
    from: u64,
}

/// How long a TV gets to jump to the place it was asked to start from, before what it reports counts.
const JUMP_MS: u64 = 10_000;
/// A TV that has not reported playing after this long counts as stopped when it says so.
const START_MS: u64 = 30_000;

/// "1:02:03" (or "1:02:03.250") in seconds; 0 for anything else, such as "NOT_IMPLEMENTED".
fn seconds(text: &str) -> u64 {
    let parts: Vec<&str> = text.trim().split(':').collect();
    if parts.len() != 3 {
        return 0;
    }
    parts.iter().try_fold(0, |total, p| p.split('.').next().unwrap_or("").parse::<u64>().map(|v| total * 60 + v)).unwrap_or(0)
}

pub struct Cast {
    catalog: Arc<Catalog>,
    log: Arc<CastLog>,
    devices: Mutex<HashMap<String, Arc<Device>>>,
    casts: Mutex<HashMap<String, CastEntry>>,
    token: String,
    port: tokio::sync::Mutex<Option<u16>>,
    last_scan: Mutex<u64>,
}

fn esc(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&apos;")
}

fn unesc(s: &str) -> String {
    s.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&apos;", "'").replace("&amp;", "&")
}

fn tag(xml: &str, name: &str) -> String {
    let re = Regex::new(&format!(r"(?is)<{name}[^>]*>(.*?)</{name}>")).ok();
    re.and_then(|r| r.captures(xml).map(|m| unesc(js_trim(&m[1])))).unwrap_or_default()
}

fn lan_ifaces() -> Vec<(Ipv4Addr, Ipv4Addr)> {
    if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter(|i| !i.is_loopback())
        .filter_map(|i| match i.addr {
            if_addrs::IfAddr::V4(v4) => Some((v4.ip, v4.netmask)),
            _ => None,
        })
        .collect()
}

fn local_ip_for(device_ip: &str) -> String {
    if device_ip.starts_with("127.") {
        return "127.0.0.1".into();
    }
    let ifs = lan_ifaces();
    if let Ok(d) = device_ip.parse::<Ipv4Addr>() {
        for (ip, mask) in &ifs {
            if u32::from(*ip) & u32::from(*mask) == u32::from(d) & u32::from(*mask) {
                return ip.to_string();
            }
        }
    }
    ifs.first().map(|(ip, _)| ip.to_string()).unwrap_or_else(|| "127.0.0.1".into())
}

fn is_private(ip: IpAddr) -> bool {
    let s = match ip {
        IpAddr::V4(v) => v.to_string(),
        IpAddr::V6(v) => match v.to_ipv4_mapped() {
            Some(m) => m.to_string(),
            None => v.to_string(),
        },
    };
    RE_PRIVATE.is_match(&s) || s == "::1"
}

fn mime_of(ext: &str) -> &'static str {
    match ext {
        "ts" => "video/mpeg",
        "mp4" | "m4v" => "video/mp4",
        "mkv" => "video/x-matroska",
        "avi" => "video/x-msvideo",
        "mov" => "video/quicktime",
        "m3u8" => "application/vnd.apple.mpegurl",
        "webm" => "video/webm",
        _ => "video/mp4",
    }
}

impl Cast {
    pub fn new(catalog: Arc<Catalog>, log_path: PathBuf) -> Arc<Cast> {
        Arc::new(Cast {
            catalog,
            log: Arc::new(CastLog::new(log_path)),
            devices: Mutex::new(HashMap::new()),
            casts: Mutex::new(HashMap::new()),
            token: random_hex(16),
            port: tokio::sync::Mutex::new(None),
            last_scan: Mutex::new(0),
        })
    }

    // ------------------------------------------------------------------ discovery

    async fn discover(self: &Arc<Self>, ms: u64) {
        let found: Arc<Mutex<HashMap<String, String>>> = Arc::new(Mutex::new(HashMap::new()));
        let mut addrs: Vec<Ipv4Addr> = lan_ifaces().into_iter().map(|(ip, _)| ip).collect();
        if addrs.is_empty() {
            addrs.push(Ipv4Addr::UNSPECIFIED);
        }
        let mut tasks = Vec::new();
        for addr in addrs {
            let found = found.clone();
            tasks.push(tokio::spawn(async move {
                let Ok(sock) = bind_ssdp(addr) else { return };
                let sock = Arc::new(sock);
                let group = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::new(239, 255, 255, 250), 1900));
                let queries: Vec<Vec<u8>> = ["urn:schemas-upnp-org:device:MediaRenderer:1", "urn:schemas-upnp-org:service:AVTransport:1"]
                    .iter()
                    .map(|st| {
                        format!("M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: \"ssdp:discover\"\r\nMX: 2\r\nST: {st}\r\n\r\n")
                            .into_bytes()
                    })
                    .collect();
                for q in &queries {
                    let _ = sock.send_to(q, group).await;
                }
                let s2 = sock.clone();
                let qs = queries.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(600)).await;
                    for q in &qs {
                        let _ = s2.send_to(q, group).await;
                    }
                });
                let deadline = tokio::time::Instant::now() + Duration::from_millis(ms);
                let mut buf = vec![0u8; 4096];
                loop {
                    match tokio::time::timeout_at(deadline, sock.recv_from(&mut buf)).await {
                        Err(_) => break,
                        Ok(Err(_)) => break,
                        Ok(Ok((n, from))) => {
                            let text = String::from_utf8_lossy(&buf[..n]).into_owned();
                            if let Some(m) = RE_LOCATION.captures(&text) {
                                lock(&found).insert(m[1].to_string(), from.ip().to_string());
                            }
                        }
                    }
                }
            }));
        }
        for t in tasks {
            let _ = t.await;
        }
        let list: Vec<(String, String)> = lock(&found).iter().map(|(a, b)| (a.clone(), b.clone())).collect();
        let jobs = list.into_iter().map(|(loc, ip)| {
            let me = self.clone();
            async move {
                let _ = me.describe(&loc, &ip).await;
            }
        });
        futures_util::future::join_all(jobs).await;
        *lock(&self.last_scan) = now_ms();
    }

    async fn describe(&self, location: &str, ip: &str) -> Res<Option<Arc<Device>>> {
        let xml =
            String::from_utf8_lossy(&util::get_buffer(location, &FetchOpts { timeout_ms: 5000, limit: 2_000_000 }).await?).into_owned();
        let udn = {
            let u = tag(&xml, "UDN");
            if u.is_empty() {
                location.to_string()
            } else {
                u
            }
        };
        let base = {
            let b = tag(&xml, "URLBase");
            if b.is_empty() {
                location.to_string()
            } else {
                b
            }
        };
        let mut av: Option<(String, String)> = None;
        for m in RE_SERVICE.captures_iter(&xml) {
            let block = &m[1];
            let ty = tag(block, "serviceType");
            if RE_AV.is_match(&ty) {
                let control =
                    Url::parse(&base).and_then(|b| b.join(&tag(block, "controlURL"))).map_err(|_| AppError::new("Invalid URL"))?;
                av = Some((ty, control.to_string()));
            }
        }
        let Some((av_type, av_control)) = av else { return Ok(None) };
        let id = hex::encode(Sha1::digest(udn.as_bytes()))[..10].to_string();
        let name = tag(&xml, "friendlyName");
        let dev = Arc::new(Device {
            id: id.clone(),
            name: if name.is_empty() { "TV".into() } else { name },
            model: tag(&xml, "modelName"),
            maker: tag(&xml, "manufacturer"),
            ip: ip.to_string(),
            av_type,
            av_control,
            seen: now_ms(),
        });
        lock(&self.devices).insert(id, dev.clone());
        Ok(Some(dev))
    }

    /// Manual add: a description URL, or just an IP address (tries the usual Samsung / generic ports).
    async fn add_manual(&self, input: &str) -> Res<Arc<Device>> {
        let text = js_trim(input).to_string();
        let tries: Vec<String> = if RE_HTTP.is_match(&text) {
            vec![text.clone()]
        } else {
            ["9197/dmr", "7676/smp_7_", "55000/dmr", "49152/description.xml", "8080/description.xml"]
                .iter()
                .map(|p| format!("http://{text}:{p}"))
                .collect()
        };
        for url in tries {
            let Ok(u) = Url::parse(&url) else { continue };
            let host = u.host_str().unwrap_or("").to_string();
            if let Ok(Some(d)) = self.describe(&url, &host).await {
                return Ok(d);
            }
        }
        Err(AppError::new("No TV answered at that address. Check that the TV is on and on the same network."))
    }

    pub async fn list(self: &Arc<Self>, refresh: bool, manual: Option<String>) -> Res<Value> {
        if let Some(m) = manual {
            self.add_manual(&m).await?;
        } else if refresh || now_ms().saturating_sub(*lock(&self.last_scan)) > 120_000 {
            self.discover(3200).await;
        }
        let mut devs = lock(&self.devices);
        let now = now_ms();
        devs.retain(|_, d| now.saturating_sub(d.seen) <= 30 * 60_000);
        Ok(Value::Array(devs.values().map(|d| d.public()).collect()))
    }

    pub fn get(&self, id: &str) -> Res<Arc<Device>> {
        lock(&self.devices).get(id).cloned().ok_or_else(|| AppError::status(404, "That TV is not in the list any more. Search again."))
    }

    // ------------------------------------------------------------------ control

    async fn soap(&self, dev: &Device, action: &str, args: &[(&str, String)]) -> Res<String> {
        let args_xml: String = args.iter().map(|(k, v)| format!("<{k}>{v}</{k}>")).collect();
        let body = format!(
            "<?xml version=\"1.0\" encoding=\"utf-8\"?><s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\" s:encodingStyle=\"http://schemas.xmlsoap.org/soap/encoding/\"><s:Body><u:{action} xmlns:u=\"{}\"><InstanceID>0</InstanceID>{args_xml}</u:{action}></s:Body></s:Envelope>",
            dev.av_type
        );
        let r = util::client()
            .post(&dev.av_control)
            .header("content-type", "text/xml; charset=\"utf-8\"")
            .header("soapaction", format!("\"{}#{action}\"", dev.av_type))
            .body(body)
            .timeout(Duration::from_secs(8))
            .send()
            .await
            .map_err(|e| if e.is_timeout() { AppError::new("The TV did not answer") } else { util::friendly(e) })?;
        let status = r.status().as_u16();
        let text = r.text().await.map_err(|e| AppError::new(e.to_string()))?;
        if status >= 300 {
            let d = tag(&text, "errorDescription");
            return Err(AppError::new(if d.is_empty() { format!("The TV refused the command ({action}, HTTP {status})") } else { d }));
        }
        Ok(text)
    }

    pub async fn control(&self, dev: &Device, action: &str) -> Res<()> {
        let sent = match action {
            "pause" => {
                self.note_casts(&dev.id, "paused from My TV");
                self.soap(dev, "Pause", &[]).await
            }
            "resume" => {
                self.note_casts(&dev.id, "resumed from My TV");
                self.soap(dev, "Play", &[("Speed", "1".into())]).await
            }
            "stop" => {
                self.note_casts(&dev.id, "stopped from My TV");
                let sent = self.soap(dev, "Stop", &[]).await;
                self.end_casts(&dev.id); // also when the TV did not answer
                sent
            }
            _ => return Err(AppError::new("Unknown action")),
        };
        sent.map(|_| ())
    }

    /// What the TV is doing with what was cast to it: "playing", "paused", "ended" (it stopped without being asked
    /// to by My TV), "unknown", or "none" when nothing is being cast to it. `position` and `duration` are in seconds,
    /// for films and episodes; the last known ones are kept when the TV stops or does not answer.
    pub async fn status(&self, dev: &Device) -> Value {
        let none = || json!({ "state": "none", "position": 0, "duration": 0 });
        let current = lock(&self.casts).iter().find(|(_, c)| c.device == dev.id).map(|(key, c)| (key.clone(), c.live));
        let Some((key, live)) = current else { return none() };
        let said = self.soap(dev, "GetTransportInfo", &[]).await.map(|x| tag(&x, "CurrentTransportState")).unwrap_or_default();
        let playing = matches!(said.as_str(), "PLAYING" | "PAUSED_PLAYBACK");
        let place = if playing && !live {
            self.soap(dev, "GetPositionInfo", &[]).await.ok().map(|x| (seconds(&tag(&x, "RelTime")), seconds(&tag(&x, "TrackDuration"))))
        } else {
            None
        };

        let mut casts = lock(&self.casts);
        let Some(c) = casts.get_mut(&key) else { return none() };
        let age = now_ms().saturating_sub(c.at);
        let state = match said.as_str() {
            "PLAYING" | "PAUSED_PLAYBACK" => {
                c.seen.started = true;
                c.seen.stops = 0;
                if let Some((position, duration)) = place {
                    if duration > 0 {
                        c.seen.duration = duration;
                    }
                    // Until it has jumped there, a TV asked to start from the middle still reports the beginning.
                    if position > 0 && (c.seen.from == 0 || age >= JUMP_MS) {
                        c.seen.position = position;
                    }
                }
                if said == "PLAYING" {
                    "playing"
                } else {
                    "paused"
                }
            }
            "STOPPED" | "NO_MEDIA_PRESENT" if c.seen.started || age > START_MS => {
                c.seen.stops = c.seen.stops.saturating_add(1);
                // TVs say odd things now and then, so one such answer is not enough.
                if c.seen.stops == 2 {
                    let at = c.seen.position;
                    let place = if at > 0 { format!(" at {}:{:02}:{:02}", at / 3600, at % 3600 / 60, at % 60) } else { String::new() };
                    c.stream.note(&format!("the TV says it stopped{place}"));
                }
                if c.seen.stops >= 2 {
                    "ended"
                } else {
                    "unknown"
                }
            }
            // No answer says nothing either way.
            "" => "unknown",
            _ => {
                c.seen.stops = 0;
                "unknown"
            }
        };
        json!({ "state": state, "position": c.seen.position, "duration": c.seen.duration })
    }

    /// A line in the cast log for what is being sent to this TV.
    fn note_casts(&self, device: &str, what: &str) {
        for c in lock(&self.casts).values().filter(|c| c.device == device) {
            c.stream.note(what);
        }
    }

    /// Ends what is being sent to a TV, so that the provider connection is given back.
    fn end_casts(&self, device: &str) {
        lock(&self.casts).retain(|_, c| {
            let other = c.device != device;
            if !other {
                c.stream.cancel.cancel();
            }
            other
        });
    }

    pub async fn play(self: &Arc<Self>, dev: Arc<Device>, src: &Source, a: PlayArgs) -> Res<Value> {
        let live = a.ty == "live";
        let upstream = self.catalog.stream_url(src, &a.ty, &a.id, Some("ts"), a.ext.as_deref()).await?;
        let guess = if live {
            if RE_M3U.is_match(&upstream) {
                "m3u8".to_string()
            } else {
                "ts".to_string()
            }
        } else {
            a.ext.clone().filter(|e| !e.is_empty()).unwrap_or_else(|| "mp4".into()).to_lowercase()
        };
        let mime = mime_of(&guess);
        let key = random_hex(12);
        let port = self.ensure_server().await?;
        let url = format!("http://{}:{port}/c/{key}.{guess}", local_ip_for(&dev.ip));
        let title = a.title.clone().unwrap_or_else(|| "My TV".into());
        let didl = format!(
            "<DIDL-Lite xmlns=\"urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\" xmlns:upnp=\"urn:schemas-upnp-org:metadata-1-0/upnp/\"><item id=\"0\" parentID=\"-1\" restricted=\"1\"><dc:title>{}</dc:title><upnp:class>object.item.videoItem</upnp:class><res protocolInfo=\"http-get:*:{mime}:*\">{}</res></item></DIDL-Lite>",
            esc(&title),
            esc(&url)
        );
        let stream = castlive::CastStream {
            url: upstream,
            tv: dev.name.clone(),
            title: title.clone(),
            log: self.log.clone(),
            cancel: CancellationToken::new(),
            readers: Default::default(),
        };
        self.note_casts(&dev.id, "replaced by a new cast");
        let _ = self.soap(&dev, "Stop", &[]).await;
        self.end_casts(&dev.id);
        stream.note("cast started");
        let from = if !live && a.resume > 5.0 { a.resume.floor() as u64 } else { 0 };
        let seen = Seen { from, position: from, ..Seen::default() };
        {
            let mut casts = lock(&self.casts);
            casts.insert(key.clone(), CastEntry { stream, device: dev.id.clone(), mime, live, at: now_ms(), seen });
            let now = now_ms();
            casts.retain(|_, c| now.saturating_sub(c.at) <= 6 * 3_600_000);
        }
        self.soap(&dev, "SetAVTransportURI", &[("CurrentURI", esc(&url)), ("CurrentURIMetaData", esc(&didl))]).await?;
        self.soap(&dev, "Play", &[("Speed", "1".into())]).await?;
        if !live && a.resume > 5.0 {
            let me = self.clone();
            let d = dev.clone();
            let t = a.resume.floor() as u64;
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(2500)).await;
                let target = format!("{:02}:{:02}:{:02}", t / 3600, (t % 3600) / 60, t % 60);
                let _ = me.soap(&d, "Seek", &[("Unit", "REL_TIME".into()), ("Target", target)]).await;
            });
        }
        Ok(json!({ "url": url }))
    }

    // ------------------------------------------------------------------ the cast listener

    /// Starts the small listener the TV pulls the stream from (port 8788, or another free one).
    async fn ensure_server(self: &Arc<Self>) -> Res<u16> {
        let mut g = self.port.lock().await;
        if let Some(p) = *g {
            return Ok(p);
        }
        let preferred = std::env::var("CAST_PORT").ok().and_then(|p| p.trim().parse::<u16>().ok()).filter(|p| *p != 0).unwrap_or(8788);
        let listener = match TcpListener::bind(("0.0.0.0", preferred)).await {
            Ok(l) => l,
            Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => TcpListener::bind(("0.0.0.0", 0)).await?,
            Err(e) => return Err(e.into()),
        };
        let port = listener.local_addr()?.port();
        let me = self.clone();
        // Not hyper: the TV needs its answers written in one exact shape (see rawhttp.rs).
        let handler: rawhttp::Handler = Arc::new(move |rq| {
            let me = me.clone();
            Box::pin(async move { me.handle(rq).await })
        });
        tokio::spawn(rawhttp::serve(listener, handler));
        *g = Some(port);
        Ok(port)
    }

    async fn handle(self: Arc<Self>, rq: rawhttp::Request) -> Resp {
        let empty = |code: u16| {
            let mut r = resp::text(code, "");
            r.headers_mut().clear();
            r
        };
        if !is_private(rq.addr.ip()) {
            return empty(403);
        }
        let parts = rq;
        let path = parts.uri.path();
        let q = Query::parse(parts.uri.query());
        if let Some(m) = RE_CAST_PATH.captures(path) {
            let entry = lock(&self.casts).get(&m[1]).map(|c| (c.stream.clone(), c.mime, c.live));
            let Some((stream, mime, live)) = entry else { return empty(404) };
            let features = if live {
                "DLNA.ORG_OP=00;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000"
            } else {
                "DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000"
            };
            let dlna = [("transferMode.dlna.org", "Streaming"), ("contentFeatures.dlna.org", features)];
            if parts.method == Method::HEAD {
                let mut r = empty(200);
                resp::set(&mut r, "content-type", mime);
                resp::set(&mut r, "accept-ranges", if live { "none" } else { "bytes" });
                return resp::with(r, &dlna);
            }
            if live {
                // No Range is passed on: a live stream has no positions to ask for.
                return resp::with(castlive::serve(stream, &self.token).await, &dlna);
            }
            let range = parts.headers.get("range").and_then(|v| v.to_str().ok());
            return resp::with(castfile::serve(stream, range, &self.token).await, &dlna);
        }
        if path == "/p" && q.get("t") == Some(self.token.as_str()) {
            return crate::proxy::proxy_to(&unb64u(q.get("u").unwrap_or("")), &parts.headers, &self.token, &[]).await;
        }
        empty(404)
    }
}

fn bind_ssdp(addr: Ipv4Addr) -> std::io::Result<UdpSocket> {
    use socket2::{Domain, Protocol, Socket, Type};
    let s = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
    s.set_reuse_address(true)?;
    s.bind(&SocketAddr::V4(SocketAddrV4::new(addr, 0)).into())?;
    let _ = s.set_multicast_if_v4(&addr);
    s.set_nonblocking(true)?;
    UdpSocket::from_std(s.into())
}
