//! What happened to each cast, in `cast.log` in the data folder, so that a cast that stops can be explained
//! afterwards. It holds TV names, channel titles and fixed wording only: no addresses and no error texts, so the
//! provider's login cannot end up in it.
use crate::store::lock;
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::SystemTime;

/// The log starts over past this size; the one before is kept as `cast.old.log`.
const MAX_BYTES: u64 = 512 * 1024;

pub struct CastLog {
    path: PathBuf,
    writing: Mutex<()>,
}

/// Names come from the playlist and from the TV: keep each to one short piece of a line.
fn plain(s: &str) -> String {
    s.chars().filter(|c| !c.is_control()).take(80).collect()
}

impl CastLog {
    pub fn new(path: PathBuf) -> CastLog {
        CastLog { path, writing: Mutex::new(()) }
    }

    /// Adds one line. A log that cannot be written is no reason to stop a cast.
    pub fn line(&self, tv: &str, title: &str, what: &str) {
        let _one_at_a_time = lock(&self.writing);
        if std::fs::metadata(&self.path).is_ok_and(|m| m.len() > MAX_BYTES) {
            let _ = std::fs::rename(&self.path, self.path.with_extension("old.log"));
        }
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&self.path) {
            let time = httpdate::fmt_http_date(SystemTime::now());
            let _ = writeln!(f, "{time}  [{}] \"{}\"  {what}", plain(tv), plain(title));
        }
    }
}
