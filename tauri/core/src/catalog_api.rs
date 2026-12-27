//! The catalog's loading, caching and lookup functions (the catalog types themselves are in `catalog.rs`).
use crate::catalog::*;
use crate::error::{AppError, Res};
use crate::js::*;
use crate::store::{lock, Source};
use crate::util;
use futures_util::FutureExt;
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::sync::Arc;

fn and_prop<'a>(v: &'a Value, key: &str) -> Option<&'a Value> {
    if truthy(v) {
        v.get(key)
    } else {
        Some(v)
    }
}

fn as_arr(v: Option<&Value>) -> Vec<Value> {
    match v {
        Some(Value::Array(a)) => a.clone(),
        Some(x) if truthy(x) => vec![x.clone()],
        _ => Vec::new(),
    }
}

fn first_or_empty(v: Option<&Value>) -> String {
    let a = as_arr(v);
    match a.first() {
        Some(x) if truthy(x) => js_string(x),
        _ => String::new(),
    }
}

fn mp4_if_empty(s: String) -> String {
    if s.is_empty() {
        "mp4".to_string()
    } else {
        s
    }
}

impl Catalog {
    async fn load_job(self: Arc<Self>, src: Source, key: String, mem_key: String, kind: Kind) -> Result<Arc<Entry>, AppError> {
        let file = self.cache_file(&src, &key);
        let is_m3u = matches!(kind, Kind::M3u);
        // A fresh cache file wins.
        if let Ok(meta) = std::fs::metadata(&file) {
            let mtime =
                meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0);
            if now_ms().saturating_sub(mtime) < TTL_MS {
                let f = file.clone();
                if let Ok(Some(data)) = tokio::task::spawn_blocking(move || Self::read_cache_file(f, is_m3u)).await {
                    let e = Arc::new(Entry { data, stale: None });
                    lock(&self.mem).insert(mem_key, (mtime, e.clone()));
                    return Ok(e);
                }
            }
        }
        let res: Res<Arc<Entry>> = async {
            let data = self.run_loader(&src, &kind).await?;
            let f = file.clone();
            let data = tokio::task::spawn_blocking(move || -> Res<Data> {
                let bytes = match &data {
                    Data::Part(p) => serde_json::to_vec(p)?,
                    Data::M3u(m) => serde_json::to_vec(m)?,
                };
                std::fs::write(&f, bytes)?;
                Ok(data)
            })
            .await
            .map_err(|_| AppError::new("internal error"))??;
            let e = Arc::new(Entry { data, stale: None });
            lock(&self.mem).insert(mem_key.clone(), (now_ms(), e.clone()));
            Ok(e)
        }
        .await;
        match res {
            Ok(e) => Ok(e),
            Err(err) => {
                // Fall back to stale data rather than showing nothing.
                let f = file.clone();
                match tokio::task::spawn_blocking(move || Self::read_cache_file(f, is_m3u)).await {
                    Ok(Some(data)) => {
                        let e = Arc::new(Entry { data, stale: Some(err.message.clone()) });
                        lock(&self.mem).insert(mem_key, (now_ms().saturating_sub(TTL_MS) + 5 * 60 * 1000, e.clone()));
                        Ok(e)
                    }
                    _ => Err(err),
                }
            }
        }
    }

    pub(crate) async fn load_cached(self: &Arc<Self>, src: &Source, key: &str, kind: Kind) -> Res<Arc<Entry>> {
        let mem_key = format!("{}:{}", src.id, key);
        if let Some((at, e)) = lock(&self.mem).get(&mem_key) {
            if now_ms().saturating_sub(*at) < TTL_MS {
                return Ok(e.clone());
            }
        }
        let job = {
            let mut inf = lock(&self.inflight);
            match inf.get(&mem_key) {
                Some(j) => j.clone(),
                None => {
                    let me = self.clone();
                    let (s, k, mk) = (src.clone(), key.to_string(), mem_key.clone());
                    // The job runs on its own task: it finishes (and fills the cache) even if the asking page goes away.
                    let handle = tokio::spawn(async move {
                        let r = me.clone().load_job(s, k, mk.clone(), kind).await;
                        lock(&me.inflight).remove(&mk);
                        r
                    });
                    let j: Job = async move { handle.await.unwrap_or_else(|_| Err(AppError::new("internal error"))) }.boxed().shared();
                    inf.insert(mem_key.clone(), j.clone());
                    j
                }
            }
        };
        job.await
    }

    pub fn forget(&self, src: &Source) {
        let prefix = format!("{}:", src.id);
        lock(&self.mem).retain(|k, _| !k.starts_with(&prefix));
        let dir = self.store.data.join("cache");
        let file_prefix = format!("{}-", src.id);
        if let Ok(rd) = std::fs::read_dir(dir) {
            for f in rd.flatten() {
                if f.file_name().to_string_lossy().starts_with(&file_prefix) {
                    let _ = std::fs::remove_file(f.path());
                }
            }
        }
    }

    pub async fn get_type(self: &Arc<Self>, src: &Source, ty: &str) -> Res<Arc<Entry>> {
        if src.kind == "xtream" {
            self.load_cached(src, ty, Kind::Xtream(ty.to_string())).await
        } else {
            self.load_cached(src, "m3u", Kind::M3u).await
        }
    }

    /// The list of one type if it is in memory, however old. Nothing is loaded for it.
    pub fn loaded_type(&self, src: &Source, ty: &str) -> Option<Arc<Entry>> {
        let key = if src.kind == "xtream" { ty } else { "m3u" };
        lock(&self.mem).get(&format!("{}:{}", src.id, key)).map(|(_, e)| e.clone())
    }

    /// The browser-safe catalog of one type, already serialised: `{cats, items, stale}`.
    pub async fn public_type(self: &Arc<Self>, src: &Source, ty: &str) -> Res<Vec<u8>> {
        let e = self.get_type(src, ty).await?;
        let ty = ty.to_string();
        tokio::task::spawn_blocking(move || -> Res<Vec<u8>> {
            let part = match &e.data {
                Data::Part(p) => p,
                Data::M3u(m) => match ty.as_str() {
                    "live" => &m.live,
                    "movie" => &m.movie,
                    "series" => &m.series,
                    _ => return Err(AppError::new("Cannot read properties of undefined (reading 'cats')")),
                },
            };
            #[derive(Serialize)]
            struct Out<'a> {
                cats: &'a [Cat],
                items: PubItems<'a>,
                stale: Option<&'a str>,
            }
            Ok(serde_json::to_vec(&Out { cats: &part.cats, items: PubItems(&part.items), stale: e.stale.as_deref() })?)
        })
        .await
        .map_err(|_| AppError::new("internal error"))?
    }

    // ---------------------------------------------------------------- playback URLs

    pub async fn stream_url(self: &Arc<Self>, src: &Source, ty: &str, id: &str, fmt: Option<&str>, ext: Option<&str>) -> Res<String> {
        if src.kind == "xtream" {
            let (base, user, pass) = xt(src);
            let (u, p) = (encode_uri_component(&user), encode_uri_component(&pass));
            let ext = ext.filter(|s| !s.is_empty()).unwrap_or("mp4");
            return Ok(match ty {
                "live" => format!("{base}/live/{u}/{p}/{id}.{}", if fmt == Some("ts") { "ts" } else { "m3u8" }),
                "movie" => format!("{base}/movie/{u}/{p}/{id}.{ext}"),
                _ => format!("{base}/series/{u}/{p}/{id}.{ext}"),
            });
        }
        let e = self.get_type(src, "m3u").await?;
        let urls = &e.m3u().ok_or_else(|| AppError::status(404, "Unknown item"))?.urls;
        let n = number_from_str(id);
        if n.is_finite() && n >= 0.0 && n == n.trunc() && (n as usize) < urls.len() {
            Ok(urls[n as usize].clone())
        } else {
            Err(AppError::status(404, "Unknown item"))
        }
    }

    // ---------------------------------------------------------------- detail (movie / series)

    pub async fn detail(self: &Arc<Self>, src: &Source, ty: &str, id: &str) -> Res<Value> {
        if src.kind == "xtream" {
            if ty == "movie" {
                let d =
                    util::get_json(&xt_api(src, "get_vod_info", &format!("&vod_id={}", encode_uri_component(id))), &json_opts()).await?;
                let empty = json!({});
                let i = d.get("info").filter(|v| truthy(v)).unwrap_or(&empty);
                let g = |k: &str| get_opt(i, k);
                let md = get(&d, "movie_data");
                let ext = if truthy(md) { str_of(md.get("container_extension")) } else { str_of(Some(md)) };
                return Ok(json!({
                    "plot": str_of(or(g("plot"), g("description"))),
                    "cast": str_of(or(g("cast"), g("actors"))),
                    "director": str_of(g("director")),
                    "genre": str_of(g("genre")),
                    "release": str_of(or(g("releasedate"), g("release_date"))),
                    "duration": str_of(g("duration")),
                    "rating": jnum(stars(or(g("rating_5based"), g("rating")))),
                    "image": str_of(or(g("movie_image"), g("cover_big"))),
                    "backdrop": str_of(Some(&Value::String(first_or_empty(g("backdrop_path"))))),
                    "trailer": str_of(g("youtube_trailer")),
                    "ext": mp4_if_empty(ext),
                }));
            }
            let d =
                util::get_json(&xt_api(src, "get_series_info", &format!("&series_id={}", encode_uri_component(id))), &json_opts()).await?;
            let empty = json!({});
            let i = d.get("info").filter(|v| truthy(v)).unwrap_or(&empty);
            let g = |k: &str| get_opt(i, k);
            let eps = get(&d, "episodes");
            let mut keys: Vec<(String, Value)> = match eps {
                Value::Object(o) => o.iter().map(|(k, v)| (k.clone(), v.clone())).collect(),
                Value::Array(a) => a.iter().enumerate().map(|(n, v)| (n.to_string(), v.clone())).collect(),
                _ => Vec::new(),
            };
            keys.sort_by(|a, b| number_from_str(&a.0).partial_cmp(&number_from_str(&b.0)).unwrap_or(std::cmp::Ordering::Equal));
            let seasons: Vec<Value> = keys
                .iter()
                .map(|(k, list)| {
                    let eps: Vec<Value> = as_arr(Some(list))
                        .iter()
                        .map(|e| {
                            let mut m = Map::new();
                            if let Some(v) = e.get("id") {
                                m.insert("i".into(), v.clone());
                            }
                            let n = to_number_opt(e.get("episode_num"));
                            m.insert("num".into(), jnum(if n.is_finite() && n != 0.0 { n } else { 0.0 }));
                            m.insert("t".into(), Value::String(str_of(e.get("title"))));
                            m.insert("x".into(), Value::String(mp4_if_empty(str_of(e.get("container_extension")))));
                            let info = get(e, "info");
                            m.insert("d".into(), Value::String(str_of(and_prop(info, "duration"))));
                            m.insert("p".into(), Value::String(str_of(and_prop(info, "plot"))));
                            m.insert("img".into(), Value::String(str_of(and_prop(info, "movie_image"))));
                            Value::Object(m)
                        })
                        .collect();
                    let n = number_from_str(k);
                    json!({ "n": jnum(n), "eps": eps })
                })
                .collect();
            return Ok(json!({
                "plot": str_of(g("plot")),
                "cast": str_of(g("cast")),
                "director": str_of(g("director")),
                "genre": str_of(g("genre")),
                "release": str_of(or(g("releaseDate"), g("release_date"))),
                "rating": jnum(stars(or(g("rating_5based"), g("rating")))),
                "image": str_of(g("cover")),
                "backdrop": first_or_empty(g("backdrop_path")),
                "seasons": seasons,
            }));
        }
        let e = self.get_type(src, "m3u").await?;
        let all = e.m3u().ok_or_else(|| AppError::status(404, "Unknown series"))?;
        if ty == "movie" {
            let ext = all
                .movie
                .items
                .iter()
                .find(|m| crate::catalog::item_id(m) == id)
                .and_then(|m| m.x.clone())
                .filter(|x| !x.is_empty())
                .unwrap_or_else(|| "mp4".into());
            return Ok(json!({ "plot": "", "ext": ext }));
        }
        let s =
            all.series.items.iter().find(|x| crate::catalog::item_id(x) == id).ok_or_else(|| AppError::status(404, "Unknown series"))?;
        let mut by_season: Vec<(i64, Vec<&Episode>)> = Vec::new();
        for ep in &s.eps {
            match by_season.iter_mut().find(|(n, _)| *n == ep.season) {
                Some((_, v)) => v.push(ep),
                None => by_season.push((ep.season, vec![ep])),
            }
        }
        by_season.sort_by_key(|(n, _)| *n);
        let seasons: Vec<Value> = by_season
            .into_iter()
            .map(|(n, mut v)| {
                v.sort_by_key(|e| e.num);
                json!({ "n": n, "eps": v.iter().map(|e| json!({ "i": e.i, "num": e.num, "t": e.t, "x": e.x })).collect::<Vec<_>>() })
            })
            .collect();
        Ok(json!({ "plot": "", "seasons": seasons, "image": s.l }))
    }

    pub async fn account(self: &Arc<Self>, src: &Source) -> Res<Value> {
        if src.kind != "xtream" {
            return Ok(json!({ "kind": src.kind }));
        }
        let d = util::get_json(&xt_api(src, "", ""), &util::FetchOpts::timeout(30_000)).await?;
        let empty = json!({});
        let u = d.get("user_info").filter(|v| truthy(v)).unwrap_or(&empty);
        let auth = u.get("auth");
        if matches!(auth, Some(Value::Number(n)) if n.as_f64() == Some(0.0)) || matches!(auth, Some(Value::String(s)) if s == "0") {
            return Err(AppError::new("The provider rejected this username or password"));
        }
        let or0 = |v: Option<&Value>| {
            let n = to_number_opt(v);
            if n.is_finite() && n != 0.0 {
                n
            } else {
                0.0
            }
        };
        let exp = match u.get("exp_date") {
            Some(v) if truthy(v) => jnum(to_number(v)),
            _ => Value::Null,
        };
        let si = get(&d, "server_info");
        let host = if truthy(si) {
            match si.get("url") {
                Some(v) if truthy(v) => v.clone(),
                _ => Value::String(String::new()),
            }
        } else {
            Value::String(String::new())
        };
        Ok(json!({
            "kind": "xtream",
            "status": str_of(u.get("status")),
            "exp": exp,
            "maxConn": jnum(or0(u.get("max_connections"))),
            "activeConn": jnum(or0(u.get("active_cons"))),
            "trial": matches!(u.get("is_trial"), Some(Value::String(s)) if s == "1"),
            "host": host,
        }))
    }
}
