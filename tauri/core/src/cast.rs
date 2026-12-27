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
use std::collections::{HashMap, HashSet};
use std::future::Future;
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
    /// Added by its address.
    pub manual: bool,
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
    /// The series for an episode ("" when not known), else `id`.
    pub item: String,
    /// The phone remote asked for it.
    pub phone: bool,
    /// The "Continue watching" entry for it, when the PC page is to add one.
    pub recent: Option<Value>,
}

struct CastEntry {
    /// The provider address, the names for the log and the signal that ends the cast.
    stream: castlive::CastStream,
    device: String,
    mime: &'static str,
    live: bool,
    at: u64,
    seen: Seen,
    /// What it is of, as asked for (see `PlayArgs`); `src` is the playlist.
    src: String,
    ty: String,
    id: String,
    item: String,
    ext: Option<String>,
    phone: bool,
    recent: Option<Value>,
}

impl CastEntry {
    fn info(&self, key: &str) -> CastInfo {
        let mut recent = self.recent.clone();
        if let Some(entry) = recent.as_mut().and_then(Value::as_object_mut) {
            entry.insert("pos".into(), json!(self.seen.position));
            if self.seen.duration > 0 {
                entry.insert("dur".into(), json!(self.seen.duration));
            }
        }
        CastInfo {
            key: key.to_string(),
            device: self.device.clone(),
            name: self.stream.tv.clone(),
            src: self.src.clone(),
            ty: self.ty.clone(),
            id: self.id.clone(),
            item: self.item.clone(),
            ext: self.ext.clone(),
            title: self.stream.title.clone(),
            phone: self.phone,
            recent,
            position: self.seen.position,
            duration: self.seen.duration,
            ended: self.seen.ended(),
        }
    }
}

/// One cast: what is on which TV.
pub struct CastInfo {
    pub key: String,
    pub device: String,
    /// The TV's name.
    pub name: String,
    pub src: String,
    pub ty: String,
    pub id: String,
    pub item: String,
    pub ext: Option<String>,
    pub title: String,
    pub phone: bool,
    /// The "Continue watching" entry, at the last place the TV reported.
    pub recent: Option<Value>,
    pub position: u64,
    pub duration: u64,
    /// The TV has stopped by itself.
    pub ended: bool,
}

impl CastInfo {
    pub fn public(&self) -> Value {
        json!({ "key": self.key, "device": self.device, "name": self.name, "src": self.src, "type": self.ty, "id": self.id,
            "ext": self.ext, "title": self.title, "phone": self.phone, "recent": self.recent })
    }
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

impl Seen {
    /// TVs say odd things now and then, so one "stopped" answer is not enough.
    fn ended(&self) -> bool {
        self.stops >= 2
    }
}

/// What a TV is told a cast allows: a film or episode can be skipped through, a live channel cannot. A film gets these
/// words twice, on the answer that carries it and in the description sent with the cast: a real Samsung allowed no
/// Seek until the description had them.
fn features(live: bool) -> &'static str {
    if live {
        "DLNA.ORG_OP=00;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000"
    } else {
        "DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000"
    }
}

/// Whether a TV reporting `at` has got to the place `to`. It may land a little short, on the nearest whole picture.
fn arrived(at: u64, to: u64) -> bool {
    at + 15 >= to && at >= to / 2
}

/// A place in a film as the cast log writes it, "1:05:09".
fn clock(seconds: u64) -> String {
    format!("{}:{:02}:{:02}", seconds / 3600, seconds % 3600 / 60, seconds % 60)
}

/// A TV asked to start from the middle is looked at once a second for this many seconds, until it has got there ...
const JUMP_LOOKS: u32 = 60;
/// ... and told to jump at most this many times, this many looks apart.
const JUMP_ASKS: u32 = 3;
const JUMP_GAP: u32 = 8;
/// A TV that has not reported playing after this long counts as stopped when it says so.
const START_MS: u64 = 30_000;
/// A TV that no search has found for this long leaves the list.
const KEEP_MS: u64 = 30 * 60_000;

/// Whether a TV stays in the list. One added by its address, or with something cast to it, always does.
fn keeps(age_ms: u64, manual: bool, casting: bool) -> bool {
    manual || casting || age_ms <= KEEP_MS
}

/// "1:02:03" (or "1:02:03.250") in seconds; 0 for anything else, such as "NOT_IMPLEMENTED".
fn seconds(text: &str) -> u64 {
    let parts: Vec<&str> = text.trim().split(':').collect();
    if parts.len() != 3 {
        return 0;
    }
    parts.iter().try_fold(0, |total, p| p.split('.').next().unwrap_or("").parse::<u64>().map(|v| total * 60 + v)).unwrap_or(0)
}

/// Runs a command for a TV on a task of its own. The handler that asked for it is dropped when its page or phone goes
/// away, and the TV must not be left with half a command.
async fn to_the_end<T: Send + 'static>(command: impl Future<Output = Res<T>> + Send + 'static) -> Res<T> {
    tokio::spawn(command).await.unwrap_or_else(|_| Err(AppError::new("internal error")))
}

pub struct Cast {
    catalog: Arc<Catalog>,
    log: Arc<CastLog>,
    devices: Mutex<HashMap<String, Arc<Device>>>,
    casts: Mutex<HashMap<String, CastEntry>>,
    /// One per TV, held while something is sent to it: see `turn`.
    turns: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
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

pub(crate) fn lan_ifaces() -> Vec<(Ipv4Addr, Ipv4Addr)> {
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

pub(crate) fn is_private(ip: IpAddr) -> bool {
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
            turns: Mutex::new(HashMap::new()),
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
                let _ = me.describe(&loc, &ip, false).await;
            }
        });
        futures_util::future::join_all(jobs).await;
        *lock(&self.last_scan) = now_ms();
    }

    async fn describe(&self, location: &str, ip: &str, manual: bool) -> Res<Option<Arc<Device>>> {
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
        let mut devices = lock(&self.devices);
        // Once added by its address, it stays so when a search describes it again.
        let manual = manual || devices.get(&id).is_some_and(|d| d.manual);
        let dev = Arc::new(Device {
            id: id.clone(),
            name: if name.is_empty() { "TV".into() } else { name },
            model: tag(&xml, "modelName"),
            maker: tag(&xml, "manufacturer"),
            ip: ip.to_string(),
            av_type,
            av_control,
            seen: now_ms(),
            manual,
        });
        devices.insert(id, dev.clone());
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
            if let Ok(Some(d)) = self.describe(&url, &host, true).await {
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
        let casting: HashSet<String> = lock(&self.casts).values().map(|c| c.device.clone()).collect();
        let mut devs = lock(&self.devices);
        let now = now_ms();
        devs.retain(|id, d| keeps(now.saturating_sub(d.seen), d.manual, casting.contains(id)));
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
            // A 502 is what the TV did: the phone remote passes those words on.
            .map_err(|e| if e.is_timeout() { AppError::status(502, "The TV did not answer") } else { util::friendly(e) })?;
        let status = r.status().as_u16();
        let text = r.text().await.map_err(|e| AppError::new(e.to_string()))?;
        if status >= 300 {
            let d = tag(&text, "errorDescription");
            let why = if d.is_empty() { format!("The TV refused the command ({action}, HTTP {status})") } else { d };
            return Err(AppError::status(502, why));
        }
        Ok(text)
    }

    /// Whoever sends this TV something holds its turn, so that `control` cannot find one cast on it and then act on
    /// another that `play` has put there meanwhile.
    fn turn(&self, device: &str) -> Arc<tokio::sync::Mutex<()>> {
        lock(&self.turns).entry(device.to_string()).or_default().clone()
    }

    /// `meant`: the key of the cast to act on, from a page that knows it. When the TV has another of ours by now,
    /// nothing is sent or ended and the answer is false. Carried out to the end even when the asker goes away.
    pub async fn control(self: &Arc<Self>, dev: &Arc<Device>, action: &str, meant: Option<&str>) -> Res<bool> {
        let (me, dev, action, meant) = (self.clone(), dev.clone(), action.to_string(), meant.map(str::to_string));
        to_the_end(async move { me.control_now(&dev, &action, meant.as_deref()).await }).await
    }

    async fn control_now(&self, dev: &Device, action: &str, meant: Option<&str>) -> Res<bool> {
        let turn = self.turn(&dev.id);
        let _turn = turn.lock().await;
        if meant.is_some_and(|key| self.cast_on(&dev.id).is_some_and(|c| c.key != key)) {
            return Ok(false);
        }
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
        sent.map(|_| true)
    }

    /// What the TV is doing with what was cast to it: "playing", "paused", "ended" (it stopped without being asked
    /// to by My TV), "unknown", or "none" when nothing is being cast to it. `position` and `duration` are in seconds,
    /// for films and episodes; the last known ones are kept when the TV stops or does not answer. `cast` is the key of
    /// that cast, "" with "none".
    pub async fn status(&self, dev: &Device) -> Value {
        self.ask(dev, true).await
    }

    /// `status` for a second asker: it leaves the count of "stopped" answers alone, so that asking more often cannot
    /// weaken that rule, and reads a single one as "ended".
    pub async fn peek(&self, dev: &Device) -> Value {
        self.ask(dev, false).await
    }

    async fn ask(&self, dev: &Device, count: bool) -> Value {
        let none = || json!({ "state": "none", "position": 0, "duration": 0, "cast": "" });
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
                if count {
                    c.seen.stops = 0;
                }
                if let Some((position, duration)) = place {
                    if duration > 0 {
                        c.seen.duration = duration;
                    }
                    // Until it gets where it was asked to start from, what a TV reports is not the place to keep: saving it
                    // would lose the one saved before.
                    if c.seen.from > 0 && arrived(position, c.seen.from) {
                        c.seen.from = 0;
                    }
                    if position > 0 && c.seen.from == 0 {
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
                if count {
                    c.seen.stops = c.seen.stops.saturating_add(1);
                    if c.seen.stops == 2 {
                        let at = c.seen.position;
                        let place = if at > 0 { format!(" at {}", clock(at)) } else { String::new() };
                        c.stream.note(&format!("the TV says it stopped{place}"));
                    }
                }
                if !count || c.seen.ended() {
                    "ended"
                } else {
                    "unknown"
                }
            }
            // No answer says nothing either way.
            "" => "unknown",
            _ => {
                if count {
                    c.seen.stops = 0;
                }
                "unknown"
            }
        };
        json!({ "state": state, "position": c.seen.position, "duration": c.seen.duration, "cast": key })
    }

    /// Every cast there is, those the TV has ended included.
    pub fn casts(&self) -> Vec<CastInfo> {
        lock(&self.casts).iter().map(|(key, c)| c.info(key)).collect()
    }

    pub fn cast_on(&self, device: &str) -> Option<CastInfo> {
        lock(&self.casts).iter().find(|(_, c)| c.device == device).map(|(key, c)| c.info(key))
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

    /// Carried out to the end even when the asker goes away.
    pub async fn play(self: &Arc<Self>, dev: Arc<Device>, src: &Source, a: PlayArgs) -> Res<Value> {
        let (me, src) = (self.clone(), src.clone());
        to_the_end(async move { me.play_now(dev, &src, a).await }).await
    }

    async fn play_now(self: &Arc<Self>, dev: Arc<Device>, src: &Source, a: PlayArgs) -> Res<Value> {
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
        // A live channel is described as it always was, which a real TV is known to play.
        let allows = if live { "*" } else { features(false) };
        let didl = format!(
            "<DIDL-Lite xmlns=\"urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\" xmlns:upnp=\"urn:schemas-upnp-org:metadata-1-0/upnp/\"><item id=\"0\" parentID=\"-1\" restricted=\"1\"><dc:title>{}</dc:title><upnp:class>object.item.videoItem</upnp:class><res protocolInfo=\"http-get:*:{mime}:{allows}\">{}</res></item></DIDL-Lite>",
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
        let turn = self.turn(&dev.id);
        let _turn = turn.lock().await; // until the TV has the new cast, or has refused it
        self.note_casts(&dev.id, "replaced by a new cast");
        let _ = self.soap(&dev, "Stop", &[]).await;
        self.end_casts(&dev.id);
        let from = if !live && a.resume > 5.0 { a.resume.floor() as u64 } else { 0 };
        if from > 0 {
            stream.note(&format!("cast started, to carry on from {}", clock(from)));
        } else {
            stream.note("cast started");
        }
        let seen = Seen { from, position: from, ..Seen::default() };
        {
            let mut casts = lock(&self.casts);
            let entry = CastEntry {
                stream,
                device: dev.id.clone(),
                mime,
                live,
                at: now_ms(),
                seen,
                src: src.id.clone(),
                ty: a.ty,
                id: a.id,
                item: a.item,
                ext: a.ext,
                phone: a.phone,
                recent: a.recent,
            };
            casts.insert(key.clone(), entry);
            let now = now_ms();
            casts.retain(|_, c| now.saturating_sub(c.at) <= 6 * 3_600_000);
        }
        let sent = async {
            self.soap(&dev, "SetAVTransportURI", &[("CurrentURI", esc(&url)), ("CurrentURIMetaData", esc(&didl))]).await?;
            self.soap(&dev, "Play", &[("Speed", "1".into())]).await
        }
        .await;
        if let Err(e) = sent {
            // A cast the TV refuses is forgotten.
            if let Some(c) = lock(&self.casts).remove(&key) {
                c.stream.cancel.cancel();
            }
            return Err(e);
        }
        if from > 0 {
            let me = self.clone();
            let d = dev.clone();
            let cast = key.clone();
            tokio::spawn(async move { me.jump(&d, &cast, from).await });
        }
        Ok(json!({ "url": url, "cast": key }))
    }

    /// Takes a TV that was asked to start from the middle there. It is told once it plays, because a Seek sent while it
    /// is still loading is refused or lost, and told again while it has not got there.
    async fn jump(&self, dev: &Device, key: &str, to: u64) {
        // `None` once the cast is stopped or replaced by something that is not to be jumped in.
        let on_tv = || lock(&self.casts).get(key).map(|c| c.stream.clone());
        let (mut asked, mut rest, mut tried, mut refused, mut at) = (0, 0, false, false, 0);
        for _ in 0..JUMP_LOOKS {
            tokio::time::sleep(Duration::from_secs(1)).await;
            let Some(stream) = on_tv() else { return };
            let said = self.soap(dev, "GetTransportInfo", &[]).await.map(|x| tag(&x, "CurrentTransportState")).unwrap_or_default();
            if !matches!(said.as_str(), "PLAYING" | "PAUSED_PLAYBACK") {
                continue;
            }
            if tried {
                at = self.soap(dev, "GetPositionInfo", &[]).await.map(|x| seconds(&tag(&x, "RelTime"))).unwrap_or(0);
                if arrived(at, to) {
                    if let Some(c) = lock(&self.casts).get_mut(key) {
                        c.seen.from = 0;
                    }
                    stream.note(&format!("jumped to {}", clock(to)));
                    return;
                }
            }
            if rest > 0 {
                rest -= 1;
                continue;
            }
            if asked == JUMP_ASKS {
                break;
            }
            // A TV that gives no place may have jumped all the same, and asking again would send it back there.
            if asked > 0 && at == 0 {
                continue;
            }
            let turn = self.turn(&dev.id);
            let _turn = turn.lock().await;
            if on_tv().is_none() {
                return;
            }
            tried = true;
            let target = format!("{:02}:{:02}:{:02}", to / 3600, to % 3600 / 60, to % 60);
            match self.soap(dev, "Seek", &[("Unit", "REL_TIME".into()), ("Target", target)]).await {
                Ok(_) => (asked, rest) = (asked + 1, JUMP_GAP),
                Err(_) => {
                    if !refused {
                        stream.note("the TV would not jump yet");
                    }
                    (refused, rest) = (true, 2);
                }
            }
        }
        if let Some(stream) = on_tv() {
            if asked > 0 && at == 0 {
                stream.note(&format!("told to jump to {}, but the TV does not say where it is", clock(to)));
            } else {
                stream.note(&format!("the TV did not jump to {}", clock(to)));
            }
        }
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
            let dlna = [("transferMode.dlna.org", "Streaming"), ("contentFeatures.dlna.org", features(live))];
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

#[cfg(test)]
mod tests {
    use super::keeps;
    #[test]
    fn keeps_tvs_added_by_address_and_tvs_in_use() {
        let old = 31 * 60_000;
        assert!(keeps(0, false, false));
        assert!(!keeps(old, false, false));
        assert!(keeps(old, true, false));
        assert!(keeps(old, false, true));
    }
}
