//! Records a live channel to `recordings/` (MPEG-TS). Handles plain streams and HLS playlists.
use crate::error::{AppError, Res};
use crate::js::{js_trim, now_ms};
use crate::resp::{self, Resp};
use crate::store::{lock, new_id, Store};
use crate::util::{self, FetchOpts, OpenOpts};
use axum::body::Body;
use axum::http::HeaderMap;
use futures_util::StreamExt;
use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio_util::io::ReaderStream;
use tokio_util::sync::CancellationToken;
use url::Url;

static RE_SAFE: Lazy<Regex> = Lazy::new(|| Regex::new(r"[^A-Za-z0-9_\- .()]+").expect("regex"));
static RE_WS: Lazy<Regex> = Lazy::new(|| Regex::new(r"\s+").expect("regex"));
static RE_HLS: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)\.m3u8?($|\?)").expect("regex"));
static RE_RANGE: Lazy<Regex> = Lazy::new(|| Regex::new(r"bytes=(\d*)-(\d*)").expect("regex"));

fn safe(s: &str) -> String {
    let a = RE_SAFE.replace_all(s, "_");
    let b = RE_WS.replace_all(&a, " ");
    let t: String = js_trim(&b).chars().take(80).collect();
    if t.is_empty() {
        "recording".to_string()
    } else {
        t
    }
}

/// `path.basename` (both kinds of separators).
pub fn basename(p: &str) -> &str {
    p.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().unwrap_or("")
}

pub struct Job {
    id: String,
    name: String,
    file: String,
    started: u64,
    bytes: AtomicU64,
    ended: AtomicBool,
    error: Mutex<Option<String>>,
    cancel: CancellationToken,
}

impl Job {
    fn view(&self) -> Value {
        json!({ "id": self.id, "name": self.name, "file": self.file, "started": self.started, "bytes": self.bytes.load(Ordering::Relaxed), "error": *lock(&self.error), "active": !self.ended.load(Ordering::SeqCst) })
    }
}

pub struct Recorder {
    dir: PathBuf,
    active: Mutex<HashMap<String, Arc<Job>>>,
}

async fn record_plain(job: &Job, url: &str, out: &mut tokio::fs::File) -> Res<()> {
    let oo = OpenOpts::new().timeout_ms(25_000);
    let up = tokio::select! {
        _ = job.cancel.cancelled() => return Ok(()),
        r = util::open(url, &oo) => r?,
    };
    if up.status() >= 400 {
        return Err(AppError::new(format!("The provider answered HTTP {}", up.status())));
    }
    let mut stream = Box::pin(up.into_stream());
    loop {
        tokio::select! {
            _ = job.cancel.cancelled() => return Ok(()),
            next = stream.next() => match next {
                None => return Ok(()),
                Some(Err(_)) => return Err(AppError::new("aborted")),
                Some(Ok(c)) => {
                    job.bytes.fetch_add(c.len() as u64, Ordering::Relaxed);
                    out.write_all(&c).await?;
                }
            }
        }
    }
}

async fn fetch(job: &Job, url: &str, limit: usize) -> Res<Option<Vec<u8>>> {
    let fo = FetchOpts::default().limit(limit);
    tokio::select! {
        _ = job.cancel.cancelled() => Ok(None),
        r = util::get_buffer(url, &fo) => r.map(Some),
    }
}

fn resolve(base: &str, rel: &str) -> Res<String> {
    Url::parse(base).and_then(|b| b.join(rel)).map(|u| u.to_string()).map_err(|_| AppError::new("Invalid URL"))
}

async fn record_hls(job: &Job, url: &str, out: &mut tokio::fs::File) -> Res<()> {
    let mut playlist = url.to_string();
    let mut seen: HashSet<String> = HashSet::new();
    let mut idle_rounds = 0;
    while !job.cancel.is_cancelled() {
        let Some(buf) = fetch(job, &playlist, 8_000_000).await? else { return Ok(()) };
        let text = String::from_utf8_lossy(&buf).into_owned();
        let lines: Vec<&str> = text.split('\n').map(js_trim).collect();
        if let Some(i) = lines.iter().position(|l| l.starts_with("#EXT-X-STREAM-INF")) {
            // master playlist: take the first variant
            let variant = lines[i + 1..].iter().find(|l| !l.is_empty() && !l.starts_with('#')).copied().unwrap_or("undefined");
            playlist = resolve(&playlist, variant)?;
            continue;
        }
        let mut fresh = 0;
        for l in &lines {
            if l.is_empty() || l.starts_with('#') {
                continue;
            }
            let seg = resolve(&playlist, l)?;
            if !seen.insert(seg.clone()) {
                continue;
            }
            fresh += 1;
            let Some(data) = fetch(job, &seg, 64_000_000).await? else { return Ok(()) };
            job.bytes.fetch_add(data.len() as u64, Ordering::Relaxed);
            out.write_all(&data).await?;
            if job.cancel.is_cancelled() {
                break;
            }
        }
        if text.contains("#EXT-X-ENDLIST") {
            break;
        }
        idle_rounds = if fresh > 0 { 0 } else { idle_rounds + 1 };
        if idle_rounds > 20 {
            return Err(AppError::new("The stream stopped"));
        }
        tokio::select! {
            _ = job.cancel.cancelled() => return Ok(()),
            _ = tokio::time::sleep(Duration::from_secs(2)) => {}
        }
    }
    Ok(())
}

impl Recorder {
    pub fn new(store: &Store) -> Arc<Recorder> {
        Arc::new(Recorder { dir: store.data.join("recordings"), active: Mutex::new(HashMap::new()) })
    }

    pub fn start(self: &Arc<Self>, url: String, name: String) -> Value {
        let id = new_id();
        let stamp = {
            // 2026-12-12-10-00  (UTC, like new Date().toISOString() with ':' and 'T' replaced)
            let ms = now_ms() as i64;
            let secs = ms / 1000;
            let days = secs.div_euclid(86400);
            let rem = secs.rem_euclid(86400);
            let (y, m, d) = civil_from_days(days);
            format!("{y:04}-{m:02}-{d:02}-{:02}-{:02}", rem / 3600, (rem % 3600) / 60)
        };
        let file = format!("{} {}.ts", safe(&name), stamp);
        let job = Arc::new(Job {
            id: id.clone(),
            name,
            file: file.clone(),
            started: now_ms(),
            bytes: AtomicU64::new(0),
            ended: AtomicBool::new(false),
            error: Mutex::new(None),
            cancel: CancellationToken::new(),
        });
        lock(&self.active).insert(id.clone(), job.clone());
        let me = self.clone();
        let path = self.dir.join(&file);
        let j = job.clone();
        tokio::spawn(async move {
            let res = async {
                let mut out = tokio::fs::File::create(&path).await?;
                let r = if RE_HLS.is_match(&url) { record_hls(&j, &url, &mut out).await } else { record_plain(&j, &url, &mut out).await };
                let _ = out.flush().await;
                r
            }
            .await;
            if let Err(e) = res {
                if !j.cancel.is_cancelled() {
                    *lock(&j.error) = Some(e.message);
                }
            }
            j.ended.store(true, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_secs(3)).await;
            lock(&me.active).remove(&j.id);
        });
        job.view()
    }

    pub fn stop(&self, id: &str) -> bool {
        match lock(&self.active).get(id) {
            Some(j) => {
                j.cancel.cancel();
                true
            }
            None => false,
        }
    }

    pub fn stop_all(&self) {
        for j in lock(&self.active).values() {
            j.cancel.cancel();
        }
    }

    pub fn list(&self) -> Res<Value> {
        let mut files: Vec<(String, u64, f64)> = Vec::new();
        for f in std::fs::read_dir(&self.dir)?.flatten() {
            let name = f.file_name().to_string_lossy().into_owned();
            if !name.ends_with(".ts") {
                continue;
            }
            let meta = f.metadata()?;
            let at = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs_f64() * 1000.0)
                .unwrap_or(0.0);
            files.push((name, meta.len(), at));
        }
        files.sort_by(|a, b| b.2.partial_cmp(&a.2).unwrap_or(std::cmp::Ordering::Equal));
        let files: Vec<Value> = files.into_iter().map(|(file, size, at)| json!({ "file": file, "size": size, "at": at })).collect();
        let active: Vec<Value> = lock(&self.active).values().map(|j| j.view()).collect();
        Ok(json!({ "files": files, "active": active }))
    }

    pub fn remove(&self, file: &str) -> Res<()> {
        let base = basename(file);
        if lock(&self.active).values().any(|j| j.file == base && !j.ended.load(Ordering::SeqCst)) {
            return Err(AppError::new("Stop this recording first"));
        }
        let p = self.dir.join(base);
        std::fs::remove_file(&p).map_err(|e| match e.kind() {
            std::io::ErrorKind::PermissionDenied => AppError::new("The recording is still being saved. Try again in a moment."),
            std::io::ErrorKind::NotFound => AppError::new(format!("ENOENT: no such file or directory, unlink '{}'", p.display())),
            _ => AppError::from(e),
        })
    }

    pub async fn serve(&self, headers: &HeaderMap, file: &str) -> Resp {
        let p = self.dir.join(basename(file));
        let Ok(meta) = tokio::fs::metadata(&p).await else {
            let mut r = resp::text(404, "Not found");
            r.headers_mut().clear();
            return r;
        };
        let size = meta.len() as i64;
        let range = headers.get("range").and_then(|v| v.to_str().ok()).and_then(|v| RE_RANGE.captures(v));
        let (mut s, mut e, mut code) = (0i64, size - 1, 200u16);
        let mut content_range = None;
        if let Some(c) = &range {
            let (g1, g2) = (c.get(1).map_or("", |m| m.as_str()), c.get(2).map_or("", |m| m.as_str()));
            if !g1.is_empty() || !g2.is_empty() {
                let n = |x: &str| x.parse::<i64>().unwrap_or(i64::MAX);
                if !g1.is_empty() {
                    s = n(g1);
                    if !g2.is_empty() {
                        e = n(g2).min(e);
                    }
                } else {
                    s = (size - n(g2)).max(0);
                }
                if s > e {
                    let mut r = resp::text(416, "");
                    r.headers_mut().clear();
                    resp::set(&mut r, "content-range", &format!("bytes */{size}"));
                    return r;
                }
                code = 206;
                content_range = Some(format!("bytes {s}-{e}/{size}"));
            }
        }
        let len = (e - s + 1).max(0) as u64;
        let mut r = resp::text(code, Body::empty());
        r.headers_mut().clear();
        resp::set(&mut r, "content-type", "video/mp2t");
        resp::set(&mut r, "accept-ranges", "bytes");
        if let Some(cr) = content_range {
            resp::set(&mut r, "content-range", &cr);
        }
        resp::set(&mut r, "content-length", &len.to_string());
        let Ok(mut f) = tokio::fs::File::open(&p).await else {
            let mut r = resp::text(404, "Not found");
            r.headers_mut().clear();
            return r;
        };
        if s > 0 && f.seek(std::io::SeekFrom::Start(s as u64)).await.is_err() {
            let mut r = resp::text(404, "Not found");
            r.headers_mut().clear();
            return r;
        }
        *r.body_mut() = Body::from_stream(ReaderStream::with_capacity(f.take(len), 64 * 1024));
        r
    }
}

fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}
