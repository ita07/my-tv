//! `db.json` persistence and the parental PIN.
//! The file format is stable, so a data folder can be copied from one computer to another.
use crate::error::{AppError, Res};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
pub struct Xtream {
    pub base: String,
    pub user: String,
    pub pass: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Source {
    pub id: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub xtream: Option<Xtream>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, rename = "epgUrl", skip_serializing_if = "Option::is_none")]
    pub epg_url: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Source {
    /// What the browser may see: everything except the password.
    ///
    /// Keys come out in a fixed order: `kind` (then `url`) is set first, then `id`, `name`,
    /// `epgUrl`, and for Xtream sources the stripped `xtream` object last. Uploaded files list `id` first.
    pub fn public(&self) -> Value {
        let mut m = Map::new();
        let put = |m: &mut Map<String, Value>, k: &str, v: Value| {
            m.insert(k.to_string(), v);
        };
        let file = self.kind == "file";
        if file {
            put(&mut m, "id", Value::String(self.id.clone()));
        }
        put(&mut m, "kind", Value::String(self.kind.clone()));
        if let (false, Some(u)) = (file, &self.url) {
            put(&mut m, "url", Value::String(u.clone()));
        }
        if !file {
            put(&mut m, "id", Value::String(self.id.clone()));
        }
        put(&mut m, "name", Value::String(self.name.clone()));
        if let Some(e) = &self.epg_url {
            put(&mut m, "epgUrl", Value::String(e.clone()));
        }
        for (k, v) in &self.extra {
            m.entry(k.clone()).or_insert_with(|| v.clone());
        }
        if let Some(x) = &self.xtream {
            put(&mut m, "xtream", serde_json::json!({ "base": x.base, "user": x.user }));
        }
        Value::Object(m)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Pin {
    pub salt: String,
    pub hash: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Db {
    #[serde(default)]
    pub sources: Vec<Source>,
    #[serde(default)]
    pub active: Option<String>,
    #[serde(default = "empty_obj")]
    pub state: Value,
    #[serde(default)]
    pub pin: Option<Pin>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

fn empty_obj() -> Value {
    Value::Object(Map::new())
}

impl Default for Db {
    fn default() -> Self {
        Db { sources: Vec::new(), active: None, state: empty_obj(), pin: None, extra: Map::new() }
    }
}

struct Fails {
    n: u32,
    until: u64,
    first: u64,
}

pub struct PinCheck {
    pub ok: bool,
    pub wait: Option<u64>,
}

pub struct Store {
    pub data: PathBuf,
    db: Mutex<Db>,
    dirty: AtomicBool,
    gen: AtomicU64,
    fails: Mutex<Fails>,
}

pub fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Where the data lives: `DATA_DIR`, else the per-user application data folder.
pub fn default_data_dir() -> PathBuf {
    if let Ok(d) = std::env::var("DATA_DIR") {
        if !d.is_empty() {
            return PathBuf::from(d);
        }
    }
    if let Ok(a) = std::env::var("APPDATA") {
        if !a.is_empty() {
            return Path::new(&a).join("My TV");
        }
    }
    if let Ok(h) = std::env::var("HOME") {
        if !h.is_empty() {
            return Path::new(&h).join(".local").join("share").join("My TV");
        }
    }
    PathBuf::from("data")
}

pub fn new_id() -> String {
    let mut b = [0u8; 5];
    rand::thread_rng().fill_bytes(&mut b);
    hex::encode(b)
}

pub fn random_hex(bytes: usize) -> String {
    let mut b = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut b);
    hex::encode(b)
}

fn hash_pin(pin: &str, salt: &str) -> Res<String> {
    // scrypt(pin, salt, 32 bytes): the salt is the hex text itself, N=16384, r=8, p=1. Stored PIN hashes depend on
    // these exact parameters, so do not change them.
    let params = scrypt::Params::new(14, 8, 1, 32).map_err(|e| AppError::new(e.to_string()))?;
    let mut out = [0u8; 32];
    scrypt::scrypt(pin.as_bytes(), salt.as_bytes(), &params, &mut out).map_err(|e| AppError::new(e.to_string()))?;
    Ok(hex::encode(out))
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

impl Store {
    pub fn open(data: PathBuf) -> Res<Arc<Store>> {
        for d in ["", "cache", "lists", "recordings"] {
            std::fs::create_dir_all(data.join(d))?;
        }
        let mut db = Db::default();
        if let Ok(text) = std::fs::read_to_string(data.join("db.json")) {
            let text = text.trim_start_matches('\u{feff}');
            if let Ok(d) = serde_json::from_str::<Db>(text) {
                db = d;
            }
        }
        Ok(Arc::new(Store {
            data,
            db: Mutex::new(db),
            dirty: AtomicBool::new(false),
            gen: AtomicU64::new(0),
            fails: Mutex::new(Fails { n: 0, until: 0, first: 0 }),
        }))
    }

    pub fn db(&self) -> MutexGuard<'_, Db> {
        lock(&self.db)
    }

    pub fn source(&self, id: &str) -> Res<Source> {
        self.db().sources.iter().find(|s| s.id == id).cloned().ok_or_else(|| AppError::status(404, "Unknown source"))
    }

    /// Write soon (debounced 250 ms).
    pub fn save(self: &Arc<Self>) {
        self.dirty.store(true, Ordering::SeqCst);
        let gen = self.gen.fetch_add(1, Ordering::SeqCst) + 1;
        let me = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(250)).await;
            if me.gen.load(Ordering::SeqCst) == gen {
                let m = me.clone();
                let _ = tokio::task::spawn_blocking(move || m.flush()).await;
            }
        });
    }

    /// Write now if something changed.
    pub fn flush(&self) {
        if !self.dirty.swap(false, Ordering::SeqCst) {
            return;
        }
        let json = match serde_json::to_vec(&*self.db()) {
            Ok(j) => j,
            Err(_) => return,
        };
        let file = self.data.join("db.json");
        let tmp = self.data.join("db.json.tmp");
        if std::fs::write(&tmp, json).is_ok() {
            let _ = std::fs::rename(&tmp, &file);
        }
    }

    // ---- parental PIN (scrypt)

    pub fn has_pin(&self) -> bool {
        self.db().pin.is_some()
    }

    pub fn set_pin(self: &Arc<Self>, pin: &str) -> Res<()> {
        let salt = random_hex(16);
        let hash = hash_pin(pin, &salt)?;
        self.db().pin = Some(Pin { salt, hash });
        self.save();
        Ok(())
    }

    pub fn clear_pin(self: &Arc<Self>) {
        self.db().pin = None;
        self.save();
    }

    pub fn check_pin(&self, pin: &str) -> PinCheck {
        let Some(p) = self.db().pin.clone() else { return PinCheck { ok: true, wait: None } };
        let now = crate::js::now_ms();
        let mut f = lock(&self.fails);
        if now < f.until {
            return PinCheck { ok: false, wait: Some((f.until - now).div_ceil(1000)) };
        }
        let a = hash_pin(pin, &p.salt).ok().and_then(|h| hex::decode(h).ok()).unwrap_or_default();
        let b = hex::decode(&p.hash).unwrap_or_default();
        if ct_eq(&a, &b) {
            f.n = 0;
            return PinCheck { ok: true, wait: None };
        }
        if now.saturating_sub(f.first) > 5 * 60 * 1000 {
            f.n = 0;
            f.first = now;
        }
        f.n += 1;
        if f.n >= 5 {
            f.until = now + 60 * 1000;
            f.n = 0;
        }
        PinCheck { ok: false, wait: None }
    }
}
