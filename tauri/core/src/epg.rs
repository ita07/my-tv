//! Programme guide: streams an XMLTV file once, keeps only a rolling window, answers queries from memory.
use crate::catalog::{xt, xt_api, Catalog};
use crate::error::{AppError, Res};
use crate::js::*;
use crate::store::{lock, Source};
use crate::util::{self, FetchOpts, OpenOpts};
use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::io::AsyncReadExt;

const WINDOW_BEFORE: i64 = 3 * 3600 * 1000;
const WINDOW_AFTER: i64 = 48 * 3600 * 1000;
const REFRESH: u64 = 6 * 3600 * 1000;

type Prog = (i64, i64, String, String);

#[derive(Default)]
struct EpgEntry {
    state: &'static str,
    at: u64,
    error: Option<String>,
    count: usize,
    by_id: Arc<HashMap<String, Vec<Prog>>>,
    names: Arc<HashMap<String, String>>,
}

pub struct Epg {
    catalog: Arc<Catalog>,
    states: Mutex<HashMap<String, Arc<Mutex<EpgEntry>>>>,
}

static RE_CDATA: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?s)<!\[CDATA\[(.*?)\]\]>").expect("regex"));
static RE_NUM_ENT: Lazy<Regex> = Lazy::new(|| Regex::new(r"&#(\d+);").expect("regex"));
static RE_CHAN: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?s)<channel\s+id="([^"]*)"[^>]*>(.*?)</channel>"#).expect("regex"));
static RE_DNAME: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?s)<display-name[^>]*>(.*?)</display-name>").expect("regex"));
static RE_START: Lazy<Regex> = Lazy::new(|| Regex::new(r#"start="([^"]*)""#).expect("regex"));
static RE_STOP: Lazy<Regex> = Lazy::new(|| Regex::new(r#"stop="([^"]*)""#).expect("regex"));
static RE_CH: Lazy<Regex> = Lazy::new(|| Regex::new(r#"channel="([^"]*)""#).expect("regex"));
static RE_TITLE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?s)<title[^>]*>(.*?)</title>").expect("regex"));
static RE_DESC: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?s)<desc[^>]*>(.*?)</desc>").expect("regex"));
static RE_TIME: Lazy<Regex> = Lazy::new(|| Regex::new(r"^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)?\s*([+-]\d{4})?").expect("regex"));

fn unesc(s: &str) -> String {
    let mut t = if s.contains("<![CDATA[") { RE_CDATA.replace_all(s, "$1").into_owned() } else { s.to_string() };
    if !t.contains('&') {
        return t;
    }
    t = t.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&apos;", "'").replace("&#39;", "'");
    if t.contains("&#") {
        t = RE_NUM_ENT
            .replace_all(&t, |c: &regex::Captures| {
                let n: u32 = c[1].parse::<u64>().map(|n| (n % 65536) as u32).unwrap_or(0xFFFD);
                char::from_u32(n).unwrap_or('\u{FFFD}').to_string()
            })
            .into_owned();
    }
    t.replace("&amp;", "&")
}

/// Days since 1970-01-01 for a civil date (proleptic Gregorian).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

fn parse_time(s: &str) -> Option<i64> {
    let m = RE_TIME.captures(s)?;
    let n = |i: usize| m.get(i).and_then(|x| x.as_str().parse::<i64>().ok()).unwrap_or(0);
    let mut t = (days_from_civil(n(1), n(2), n(3)) * 86400 + n(4) * 3600 + n(5) * 60 + n(6)) * 1000;
    if let Some(z) = m.get(7) {
        let z = z.as_str();
        let sign = if z.starts_with('-') { -1 } else { 1 };
        let mins = z[1..3].parse::<i64>().unwrap_or(0) * 60 + z[3..5].parse::<i64>().unwrap_or(0);
        t -= sign * mins * 60000;
    }
    Some(t)
}

struct Builder {
    lo: i64,
    hi: i64,
    by_id: HashMap<String, Vec<Prog>>,
    names: HashMap<String, String>,
    count: usize,
}

impl Builder {
    fn handle(&mut self, block: &str) {
        if block.contains("<channel ") {
            for c in RE_CHAN.captures_iter(block) {
                let id = c[1].to_lowercase();
                for d in RE_DNAME.captures_iter(&c[2]) {
                    self.names.insert(js_trim(&unesc(&d[1])).to_lowercase(), id.clone());
                }
            }
        }
        let Some(at) = block.rfind("<programme") else { return };
        let p = &block[at..];
        let Some(head) = p.find('>') else { return };
        let attrs = &p[..head];
        let s = RE_START.captures(attrs).and_then(|c| parse_time(&c[1]));
        let e = RE_STOP.captures(attrs).and_then(|c| parse_time(&c[1]));
        let ch = RE_CH.captures(attrs).map(|c| c[1].to_string());
        let (Some(s), Some(e), Some(ch)) = (s, e, ch) else { return };
        if ch.is_empty() || e <= self.lo || s >= self.hi {
            return;
        }
        let title = RE_TITLE.captures(p).map(|t| js_trim(&unesc(&t[1])).to_string()).unwrap_or_default();
        let desc = RE_DESC.captures(p).map(|d| js_trim(&unesc(&d[1])).chars().take(600).collect::<String>()).unwrap_or_default();
        self.by_id.entry(ch.to_lowercase()).or_default().push((s, e, title, desc));
        self.count += 1;
    }
}

fn read_err() -> AppError {
    AppError::coded("ECONNRESET", "The connection to the provider was interrupted.")
}

impl Epg {
    pub fn new(catalog: Arc<Catalog>) -> Arc<Epg> {
        Arc::new(Epg { catalog, states: Mutex::new(HashMap::new()) })
    }

    async fn epg_url(&self, src: &Source) -> String {
        if let Some(u) = &src.epg_url {
            if !u.is_empty() {
                return u.clone();
            }
        }
        if src.kind == "xtream" {
            let (base, user, pass) = xt(src);
            return format!("{base}/xmltv.php?username={}&password={}", encode_uri_component(&user), encode_uri_component(&pass));
        }
        match self.catalog.get_type(src, "m3u").await {
            Ok(e) => e.m3u().map(|m| m.epg.clone()).unwrap_or_default(),
            Err(_) => String::new(),
        }
    }

    async fn build_inner(&self, src: &Source, entry: &Arc<Mutex<EpgEntry>>) -> Res<()> {
        let url = self.epg_url(src).await;
        if url.is_empty() {
            lock(entry).state = "none";
            return Ok(());
        }
        let d = util::open_decoded(&url, OpenOpts::new().timeout_ms(120_000)).await?;
        let mut reader = d.reader;
        let now = now_ms() as i64;
        let mut b = Builder { lo: now - WINDOW_BEFORE, hi: now + WINDOW_AFTER, by_id: HashMap::new(), names: HashMap::new(), count: 0 };
        let mut buf: Vec<u8> = Vec::new();
        let mut chunk = vec![0u8; 256 * 1024];
        let finder = memchr::memmem::Finder::new(b"</programme>");
        loop {
            let n = reader.read(&mut chunk).await.map_err(|_| read_err())?;
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
            let mut start = 0;
            while let Some(rel) = finder.find(&buf[start..]) {
                let end = start + rel + 12;
                b.handle(&String::from_utf8_lossy(&buf[start..end]));
                start = end;
            }
            buf.drain(..start);
            if buf.len() > 8_000_000 {
                let cut = buf.len() - 1_000_000;
                buf.drain(..cut);
            }
            tokio::task::yield_now().await;
        }
        for arr in b.by_id.values_mut() {
            arr.sort_by_key(|p| p.0);
        }
        let mut en = lock(entry);
        en.by_id = Arc::new(b.by_id);
        en.names = Arc::new(b.names);
        en.count = b.count;
        en.state = if b.count > 0 { "ready" } else { "empty" };
        en.at = now_ms();
        Ok(())
    }

    /// Returns the current entry and starts a (re)build when there is none or it is old.
    fn status(self: &Arc<Self>, src: &Source) -> Arc<Mutex<EpgEntry>> {
        let mut states = lock(&self.states);
        let existing = states.get(&src.id).cloned();
        let rebuild = match &existing {
            None => true,
            Some(e) => {
                let e = lock(e);
                e.at != 0 && now_ms().saturating_sub(e.at) > REFRESH && e.state != "loading"
            }
        };
        if !rebuild {
            return existing.unwrap_or_default_entry();
        }
        let (by_id, names) = match &existing {
            Some(p) => {
                let p = lock(p);
                (p.by_id.clone(), p.names.clone())
            }
            None => Default::default(),
        };
        let entry = Arc::new(Mutex::new(EpgEntry { state: "loading", at: 0, error: None, count: 0, by_id, names }));
        states.insert(src.id.clone(), entry.clone());
        let me = self.clone();
        let (s, e2) = (src.clone(), entry.clone());
        tokio::spawn(async move {
            if let Err(err) = me.build_inner(&s, &e2).await {
                let mut en = lock(&e2);
                en.state = "error";
                en.error = Some(err.message);
                en.at = now_ms().saturating_sub(REFRESH) + 60_000;
            }
        });
        entry
    }

    /// ids: guide channel ids (or channel names as a fallback).
    pub fn query(self: &Arc<Self>, src: &Source, ids: &[String], from: i64, to: i64, with_desc: bool) -> Value {
        let entry = self.status(src);
        let (state, error, count, at, by_id, names) = {
            let e = lock(&entry);
            (e.state, e.error.clone(), e.count, e.at, e.by_id.clone(), e.names.clone())
        };
        let mut out = Map::new();
        for raw in ids {
            let k = raw.to_lowercase();
            let arr = by_id.get(&k).or_else(|| names.get(&k).and_then(|n| by_id.get(n)));
            let Some(arr) = arr else { continue };
            let list: Vec<Value> = arr
                .iter()
                .filter(|p| p.1 > from && p.0 < to)
                .map(|p| if with_desc { json!([p.0, p.1, p.2, p.3]) } else { json!([p.0, p.1, p.2]) })
                .collect();
            out.insert(raw.clone(), Value::Array(list));
        }
        json!({ "state": state, "error": error, "count": count, "at": at, "ch": out })
    }

    /// Fallback for Xtream providers without XMLTV: short guide of a single channel.
    pub async fn short(&self, src: &Source, stream_id: &str) -> Res<Value> {
        if src.kind != "xtream" {
            return Ok(json!([]));
        }
        let url = xt_api(src, "get_short_epg", &format!("&stream_id={}&limit=8", encode_uri_component(stream_id)));
        let d = util::get_json(&url, &FetchOpts::timeout(60_000)).await?;
        let dec = |v: Option<&Value>| String::from_utf8_lossy(&b64_decode(&str_of(v))).into_owned();
        let list = match d.get("epg_listings") {
            Some(Value::Array(a)) => a.clone(),
            _ => Vec::new(),
        };
        let out: Vec<Value> = list
            .iter()
            .map(|p| {
                let ts = |k: &str| {
                    let n = to_number_opt(p.get(k));
                    (if n.is_finite() { n } else { 0.0 }) * 1000.0
                };
                json!([
                    jnum(ts("start_timestamp")),
                    jnum(ts("stop_timestamp")),
                    dec(p.get("title")),
                    dec(p.get("description")).chars().take(600).collect::<String>()
                ])
            })
            .collect();
        Ok(Value::Array(out))
    }

    pub fn forget(&self, id: &str) {
        lock(&self.states).remove(id);
    }
}

trait UnwrapEntry {
    fn unwrap_or_default_entry(self) -> Arc<Mutex<EpgEntry>>;
}

impl UnwrapEntry for Option<Arc<Mutex<EpgEntry>>> {
    fn unwrap_or_default_entry(self) -> Arc<Mutex<EpgEntry>> {
        self.unwrap_or_else(|| Arc::new(Mutex::new(EpgEntry { state: "loading", ..Default::default() })))
    }
}
