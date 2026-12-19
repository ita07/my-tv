//! Normalised catalog (live / movie / series) from an Xtream provider or an M3U playlist.
//!
//! Item shape sent to the browser (short keys keep large lists small):
//!   i id, n name, c category id, l logo, e epg id, r rating (0-5), a added (unix s), y year, x file extension
use crate::error::{AppError, Res};
use crate::js::*;
use crate::store::{Source, Store};
use crate::util::{self, FetchOpts, OpenOpts};
use futures_util::future::{BoxFuture, Shared};
use once_cell::sync::Lazy;
use regex::Regex;
use serde::de::{DeserializeSeed, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde::ser::SerializeMap;
use serde::{Deserialize, Serialize, Serializer};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};

pub(crate) const TTL_MS: u64 = 12 * 3600 * 1000;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Cat {
    pub id: String,
    pub n: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Episode {
    pub i: i64,
    pub season: i64,
    pub num: i64,
    pub t: String,
    pub x: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Item {
    /// Absent when the provider sent no id (JS `undefined`, left out of the JSON); `null` stays `null`.
    #[serde(default, deserialize_with = "some", skip_serializing_if = "Option::is_none")]
    pub i: Option<Value>,
    pub n: String,
    pub c: String,
    pub l: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub e: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub r: Option<Num>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub a: Option<Num>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub y: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub x: Option<String>,
    #[serde(default, rename = "_eps", skip_serializing_if = "Vec::is_empty")]
    pub eps: Vec<Episode>,
}

/// `String(item.i)`: a missing id reads as "undefined".
pub(crate) fn item_id(it: &Item) -> String {
    it.i.as_ref().map_or_else(|| "undefined".to_string(), js_string)
}

/// An item as the browser sees it (no episode list).
struct PubItem<'a>(&'a Item);

impl Serialize for PubItem<'_> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let it = self.0;
        let mut m = s.serialize_map(None)?;
        if let Some(i) = &it.i {
            m.serialize_entry("i", i)?;
        }
        m.serialize_entry("n", &it.n)?;
        m.serialize_entry("c", &it.c)?;
        m.serialize_entry("l", &it.l)?;
        if let Some(e) = &it.e {
            m.serialize_entry("e", e)?;
        }
        if let Some(r) = &it.r {
            m.serialize_entry("r", r)?;
        }
        if let Some(a) = &it.a {
            m.serialize_entry("a", a)?;
        }
        if let Some(y) = &it.y {
            m.serialize_entry("y", y)?;
        }
        if let Some(x) = &it.x {
            m.serialize_entry("x", x)?;
        }
        m.end()
    }
}

pub(crate) struct PubItems<'a>(pub &'a [Item]);

impl Serialize for PubItems<'_> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.collect_seq(self.0.iter().map(PubItem))
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Part {
    pub cats: Vec<Cat>,
    pub items: Vec<Item>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct M3uAll {
    pub live: Part,
    pub movie: Part,
    pub series: Part,
    pub urls: Vec<String>,
    #[serde(default)]
    pub epg: String,
}

#[derive(Debug)]
pub enum Data {
    Part(Part),
    M3u(M3uAll),
}

#[derive(Debug)]
pub struct Entry {
    pub data: Data,
    pub stale: Option<String>,
}

impl Entry {
    pub fn m3u(&self) -> Option<&M3uAll> {
        match &self.data {
            Data::M3u(m) => Some(m),
            Data::Part(_) => None,
        }
    }
}

pub(crate) type Job = Shared<BoxFuture<'static, Result<Arc<Entry>, AppError>>>;

pub struct Catalog {
    pub(crate) store: Arc<Store>,
    pub(crate) mem: Mutex<HashMap<String, (u64, Arc<Entry>)>>,
    pub(crate) inflight: Mutex<HashMap<String, Job>>,
}

/// Credentials of an Xtream source with the trailing slashes of the base removed.
pub fn xt(src: &Source) -> (String, String, String) {
    let x = src.xtream.clone().unwrap_or_default();
    (x.base.trim_end_matches('/').to_string(), x.user, x.pass)
}

pub fn xt_api(src: &Source, action: &str, extra: &str) -> String {
    let (base, user, pass) = xt(src);
    format!(
        "{base}/player_api.php?username={}&password={}{}{extra}",
        encode_uri_component(&user),
        encode_uri_component(&pass),
        if action.is_empty() { String::new() } else { format!("&action={action}") }
    )
}

pub(crate) fn json_opts() -> FetchOpts {
    FetchOpts::timeout(60_000)
}

static RE_YEAR: Lazy<Regex> = Lazy::new(|| Regex::new(r"(19|20)\d{2}").expect("regex"));

fn num(v: Option<&Value>) -> f64 {
    let n = match v {
        Some(Value::String(s)) => parse_float(s),
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        // parseFloat(String(v)): arrays read as their joined text, objects and booleans come out as NaN.
        Some(v @ (Value::Array(_) | Value::Object(_))) => parse_float(&js_string(v)),
        _ => f64::NAN,
    };
    if n.is_finite() {
        n
    } else {
        0.0
    }
}

fn year_of(s: &str) -> u32 {
    RE_YEAR.find(s).and_then(|m| m.as_str().parse().ok()).unwrap_or(0)
}

fn year(v: Option<&Value>) -> u32 {
    match v {
        Some(x) if truthy(x) => year_of(&js_string(x)),
        _ => 0,
    }
}

pub(crate) fn stars(v: Option<&Value>) -> f64 {
    let n = num(v);
    if n > 5.0 {
        js_round(n) / 2.0
    } else {
        js_round(n * 10.0) / 10.0
    }
}

// ---------------------------------------------------------------- Xtream

fn some<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

#[derive(Deserialize, Default)]
struct Raw {
    #[serde(default, deserialize_with = "some")]
    stream_id: Option<Value>,
    #[serde(default, deserialize_with = "some")]
    series_id: Option<Value>,
    #[serde(default, deserialize_with = "some")]
    name: Option<Value>,
    #[serde(default, deserialize_with = "some")]
    category_id: Option<Value>,
    #[serde(default, deserialize_with = "some")]
    stream_icon: Option<Value>,
    #[serde(default, deserialize_with = "some")]
    epg_channel_id: Option<Value>,
    #[serde(default, deserialize_with = "some")]
    added: Option<Value>,
    #[serde(default, deserialize_with = "some")]
    rating_5based: Option<Value>,
    #[serde(default, deserialize_with = "some")]
    rating: Option<Value>,
    #[serde(default, deserialize_with = "some")]
    year: Option<Value>,
    #[serde(default, rename = "releaseDate", deserialize_with = "some")]
    release_date_camel: Option<Value>,
    #[serde(default, deserialize_with = "some")]
    release_date: Option<Value>,
    #[serde(default, deserialize_with = "some")]
    container_extension: Option<Value>,
    #[serde(default, deserialize_with = "some")]
    cover: Option<Value>,
    #[serde(default, deserialize_with = "some")]
    last_modified: Option<Value>,
}

#[derive(Clone, Copy)]
enum Ty {
    Live,
    Movie,
    Series,
}

fn build_item(ty: Ty, x: Raw) -> Item {
    let name = str_or_empty(x.name.as_ref());
    let cat = js_string_opt(x.category_id.as_ref());
    match ty {
        Ty::Live => Item {
            i: x.stream_id,
            n: name,
            c: cat,
            l: str_or_empty(x.stream_icon.as_ref()),
            e: Some(str_or_empty(x.epg_channel_id.as_ref())),
            r: None,
            a: Some(Num(num(x.added.as_ref()))),
            y: None,
            x: None,
            eps: Vec::new(),
        },
        Ty::Movie => {
            let y = {
                let nv = Value::String(name.clone());
                let v = or(or(x.year.as_ref(), x.release_date_camel.as_ref()), Some(&nv));
                year(v)
            };
            Item {
                i: x.stream_id,
                n: name,
                c: cat,
                l: str_or_empty(x.stream_icon.as_ref()),
                e: None,
                r: Some(Num(stars(or(x.rating_5based.as_ref(), x.rating.as_ref())))),
                a: Some(Num(num(x.added.as_ref()))),
                y: Some(y),
                x: Some(match x.container_extension.as_ref() {
                    Some(v) if truthy(v) => js_string(v),
                    _ => "mp4".to_string(),
                }),
                eps: Vec::new(),
            }
        }
        Ty::Series => {
            let y = {
                let nv = Value::String(name.clone());
                let v = or(or(x.release_date_camel.as_ref(), x.release_date.as_ref()), Some(&nv));
                year(v)
            };
            Item {
                i: x.series_id,
                n: name,
                c: cat,
                l: str_or_empty(x.cover.as_ref()),
                e: None,
                r: Some(Num(stars(or(x.rating_5based.as_ref(), x.rating.as_ref())))),
                a: Some(Num(num(x.last_modified.as_ref()))),
                y: Some(y),
                x: None,
                eps: Vec::new(),
            }
        }
    }
}

/// Reads a provider list straight into items, without building a generic JSON tree first.
struct ListSeed(Ty);

impl<'de> DeserializeSeed<'de> for ListSeed {
    type Value = Option<Vec<Item>>;
    fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<Self::Value, D::Error> {
        d.deserialize_any(ListVisitor(self.0))
    }
}

struct ListVisitor(Ty);

impl<'de> Visitor<'de> for ListVisitor {
    type Value = Option<Vec<Item>>;
    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("a list")
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        let mut out = Vec::with_capacity(seq.size_hint().unwrap_or(0).min(1 << 20));
        while let Some(raw) = seq.next_element::<Raw>()? {
            out.push(build_item(self.0, raw));
        }
        Ok(Some(out))
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
        while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
        Ok(None)
    }
    fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
        Ok(None)
    }
    fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
        Ok(None)
    }
    fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
        Ok(None)
    }
    fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
        Ok(None)
    }
    fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
        Ok(None)
    }
    fn visit_unit<E>(self) -> Result<Self::Value, E> {
        Ok(None)
    }
}

fn parse_items(buf: &[u8], ty: Ty) -> Res<Option<Vec<Item>>> {
    let bad = || AppError::new("The provider returned an unreadable answer");
    let mut de = serde_json::Deserializer::from_slice(buf);
    let r = ListSeed(ty).deserialize(&mut de).map_err(|_| bad())?;
    de.end().map_err(|_| bad())?;
    Ok(r)
}

fn parse_cats(v: Value) -> Vec<Cat> {
    match v {
        Value::Array(a) => a
            .iter()
            .map(|x| Cat {
                id: js_string_opt(x.get("category_id")),
                n: match x.get("category_name") {
                    Some(n) if truthy(n) => js_string(n),
                    _ => "Other".to_string(),
                },
            })
            .collect(),
        _ => Vec::new(),
    }
}

// ---------------------------------------------------------------- M3U

#[derive(Default)]
struct Inf {
    name: String,
    group: String,
    logo: String,
    epg: String,
    url: String,
}

static RE_ATTR: Lazy<Regex> = Lazy::new(|| Regex::new(r#"([A-Za-z0-9_-]+)="([^"]*)""#).expect("regex"));
static RE_TVG: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?i)(?:url-tvg|x-tvg-url)="([^"]+)""#).expect("regex"));
static RE_EP: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^(.*?)[\s._-]+S(\d{1,3})[\s._-]*E(\d{1,4})").expect("regex"));
static RE_VOD: Lazy<Regex> = Lazy::new(|| Regex::new(r"\.(mkv|mp4|avi|mov|m4v|wmv|flv|webm)$").expect("regex"));
static RE_EXT: Lazy<Regex> = Lazy::new(|| Regex::new(r"\.(\w+)$").expect("regex"));

fn parse_inf(line: &str) -> Inf {
    let mut a_name = String::new();
    let (mut group, mut logo, mut epg) = (String::new(), String::new(), String::new());
    for c in RE_ATTR.captures_iter(line) {
        let v = c[2].to_string();
        match c[1].to_lowercase().as_str() {
            "tvg-name" => a_name = v,
            "group-title" => group = v,
            "tvg-logo" => logo = v,
            "tvg-id" => epg = v,
            _ => {}
        }
    }
    let rest = RE_ATTR.replace_all(line, "");
    let from = rest.find(',').map(|i| i + 1).unwrap_or(0);
    let name = js_trim(&rest[from..]).to_string();
    Inf { name: if name.is_empty() { a_name } else { name }, group, logo, epg, url: String::new() }
}

#[derive(Default)]
struct CatMap {
    ids: HashMap<String, String>,
}

struct M3uBuilder {
    out: M3uAll,
    cats: [CatMap; 3],
    series_map: HashMap<(String, String), usize>,
    count: usize,
}

impl M3uBuilder {
    fn new() -> Self {
        M3uBuilder { out: M3uAll::default(), cats: Default::default(), series_map: HashMap::new(), count: 0 }
    }

    fn cat(&mut self, ty: usize, name: &str) -> String {
        let key = if name.is_empty() { "Other" } else { name };
        let m = &mut self.cats[ty];
        if let Some(id) = m.ids.get(key) {
            return id.clone();
        }
        let id = (m.ids.len() + 1).to_string();
        m.ids.insert(key.to_string(), id.clone());
        let part = match ty {
            0 => &mut self.out.live,
            1 => &mut self.out.movie,
            _ => &mut self.out.series,
        };
        part.cats.push(Cat { id: id.clone(), n: key.to_string() });
        id
    }

    fn push(&mut self, e: Inf) {
        let idx = self.count;
        self.count += 1;
        let lower = e.url.to_lowercase();
        let lower = lower.split('?').next().unwrap_or("").to_string();
        let ep = RE_EP.captures(&e.name);
        let vod_ext = RE_VOD.is_match(&lower);
        let ty = if lower.contains("/series/") || (ep.is_some() && vod_ext) {
            2
        } else if lower.contains("/movie/") || vod_ext {
            1
        } else {
            0
        };
        let ext = RE_EXT.captures(&lower).map(|c| c[1].to_string()).unwrap_or_else(|| "mp4".to_string());
        let yr = year_of(&e.name);
        let idx_v = Some(json!(idx));
        match ty {
            0 => {
                let c = self.cat(0, &e.group);
                self.out.live.items.push(Item {
                    i: idx_v,
                    n: e.name,
                    c,
                    l: e.logo,
                    e: Some(e.epg),
                    r: None,
                    a: None,
                    y: None,
                    x: None,
                    eps: Vec::new(),
                });
            }
            1 => {
                let c = self.cat(1, &e.group);
                self.out.movie.items.push(Item {
                    i: idx_v,
                    n: e.name,
                    c,
                    l: e.logo,
                    e: None,
                    r: Some(Num(0.0)),
                    a: Some(Num(0.0)),
                    y: Some(yr),
                    x: Some(ext),
                    eps: Vec::new(),
                });
            }
            _ => {
                let title = ep.as_ref().map(|c| js_trim(&c[1]).to_string()).unwrap_or_else(|| e.name.clone());
                let key = (e.group.clone(), title.clone());
                let pos = match self.series_map.get(&key) {
                    Some(p) => *p,
                    None => {
                        let c = self.cat(2, &e.group);
                        let n = self.out.series.items.len();
                        self.out.series.items.push(Item {
                            i: Some(json!(n + 1)),
                            n: title,
                            c,
                            l: e.logo.clone(),
                            e: None,
                            r: Some(Num(0.0)),
                            a: Some(Num(0.0)),
                            y: Some(yr),
                            x: None,
                            eps: Vec::new(),
                        });
                        self.series_map.insert(key, n);
                        n
                    }
                };
                let s = &mut self.out.series.items[pos];
                let (season, number) = match &ep {
                    Some(c) => (c[2].parse().unwrap_or(1), c[3].parse().unwrap_or(0)),
                    None => (1, s.eps.len() as i64 + 1),
                };
                s.eps.push(Episode { i: idx as i64, season, num: number, t: e.name, x: ext });
            }
        }
        self.out.urls.push(e.url);
    }
}

async fn m3u_all(store: &Store, src: &Source) -> Res<M3uAll> {
    let reader: Box<dyn AsyncRead + Send + Unpin> = if src.kind == "file" {
        let p = store.data.join("lists").join(format!("{}.m3u", src.id));
        Box::new(tokio::fs::File::open(&p).await.map_err(|e| AppError::new(format!("{}: {}", e, p.display())))?)
    } else {
        let url = src.url.clone().unwrap_or_default();
        util::open_decoded(&url, OpenOpts::new().timeout_ms(120_000)).await?.reader
    };
    let mut br = BufReader::with_capacity(256 * 1024, reader);
    let mut b = M3uBuilder::new();
    let mut cur: Option<Inf> = None;
    let mut epg = String::new();
    let mut raw = Vec::new();
    let mut yield_count = 0u32;
    loop {
        raw.clear();
        let n = br
            .read_until(b'\n', &mut raw)
            .await
            .map_err(|_| AppError::coded("ECONNRESET", "The connection to the provider was interrupted."))?;
        if n == 0 {
            break;
        }
        let text = String::from_utf8_lossy(&raw);
        for piece in text.split('\r') {
            let line = js_trim(piece);
            if line.is_empty() {
                continue;
            }
            if line.starts_with("#EXTINF") {
                cur = Some(parse_inf(line));
            } else if line.starts_with("#EXTGRP:") && cur.is_some() {
                if let Some(c) = cur.as_mut() {
                    if c.group.is_empty() {
                        c.group = js_trim(&line[8..]).to_string();
                    }
                }
            } else if line.starts_with("#EXTM3U") {
                if let Some(m) = RE_TVG.captures(line) {
                    epg = js_trim(m[1].split(',').next().unwrap_or("")).to_string();
                }
            } else if !line.starts_with('#') {
                if let Some(mut c) = cur.take() {
                    c.url = line.to_string();
                    b.push(c);
                }
            }
        }
        yield_count += 1;
        if yield_count % 2000 == 0 {
            tokio::task::yield_now().await;
        }
    }
    if b.count == 0 {
        return Err(AppError::new("No channels found in this playlist"));
    }
    let mut out = b.out;
    out.epg = epg;
    Ok(out)
}

// ---------------------------------------------------------------- the catalog object

pub(crate) enum Kind {
    Xtream(String),
    M3u,
}

impl Catalog {
    pub fn new(store: Arc<Store>) -> Arc<Catalog> {
        Arc::new(Catalog { store, mem: Mutex::new(HashMap::new()), inflight: Mutex::new(HashMap::new()) })
    }

    pub(crate) fn cache_file(&self, src: &Source, key: &str) -> PathBuf {
        let safe: String = key.chars().map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' }).collect();
        self.store.data.join("cache").join(format!("{}-{}.json", src.id, safe))
    }

    async fn xtream_type(&self, src: &Source, ty: &str) -> Res<Part> {
        let (cats, list) = match ty {
            "live" => ("get_live_categories", "get_live_streams"),
            "movie" => ("get_vod_categories", "get_vod_streams"),
            _ => ("get_series_categories", "get_series"),
        };
        let kind = match ty {
            "live" => Ty::Live,
            "movie" => Ty::Movie,
            _ => Ty::Series,
        };
        let cats_url = xt_api(src, cats, "");
        let list_url = xt_api(src, list, "");
        let (jo, lo) = (json_opts(), FetchOpts::timeout(180_000));
        let (c, l) = tokio::join!(
            async { util::get_json(&cats_url, &jo).await.unwrap_or(Value::Array(Vec::new())) },
            util::get_json_bytes(&list_url, &lo)
        );
        let buf = l?;
        let items = tokio::task::spawn_blocking(move || parse_items(&buf, kind))
            .await
            .map_err(|_| AppError::new("The provider returned an unreadable answer"))??;
        let items = items.ok_or_else(|| AppError::new(format!("The provider did not return a list for {ty}")))?;
        Ok(Part { cats: parse_cats(c), items })
    }

    pub(crate) async fn run_loader(&self, src: &Source, kind: &Kind) -> Res<Data> {
        match kind {
            Kind::Xtream(ty) => Ok(Data::Part(self.xtream_type(src, ty).await?)),
            Kind::M3u => Ok(Data::M3u(m3u_all(&self.store, src).await?)),
        }
    }

    pub(crate) fn read_cache_file(path: PathBuf, is_m3u: bool) -> Option<Data> {
        let bytes = std::fs::read(path).ok()?;
        if is_m3u {
            serde_json::from_slice::<M3uAll>(&bytes).ok().map(Data::M3u)
        } else {
            serde_json::from_slice::<Part>(&bytes).ok().map(Data::Part)
        }
    }
}
