//! Public link for sharing: runs Cloudflare's free "quick tunnel" (cloudflared) if it is installed.
//! The tunnel only forwards to the small share listener, never to the main app,
//! and it is stopped again when nothing is being shared.
use crate::error::{AppError, Res};
use crate::store::lock;
use futures_util::future::{BoxFuture, Shared};
use futures_util::FutureExt;
use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

static RE_URL: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)https://([a-z0-9-]+)\.trycloudflare\.com").expect("regex"));

type Starting = Shared<BoxFuture<'static, Result<String, AppError>>>;

struct St {
    kill: Option<CancellationToken>,
    url: Option<String>,
    state: &'static str,
    error: Option<String>,
    starting: Option<Starting>,
    stop_timer: Option<JoinHandle<()>>,
    gen: u64,
}

pub struct Tunnel {
    st: Mutex<St>,
}

fn exists(p: &Path) -> bool {
    p.is_file()
}

/// Where cloudflared is, in this order: `CLOUDFLARED`, a `tools` folder next to the program, WinGet links,
/// Program Files, then the PATH.
pub fn find() -> Option<PathBuf> {
    let name = if cfg!(windows) { "cloudflared.exe" } else { "cloudflared" };
    let mut cands: Vec<PathBuf> = Vec::new();
    if let Ok(c) = std::env::var("CLOUDFLARED") {
        if !c.is_empty() {
            cands.push(PathBuf::from(c));
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            cands.push(dir.join("tools").join(name));
        }
    }
    if cfg!(windows) {
        if let Ok(la) = std::env::var("LOCALAPPDATA") {
            cands.push(Path::new(&la).join("Microsoft").join("WinGet").join("Links").join(name));
        }
        if let Ok(pf) = std::env::var("ProgramFiles") {
            cands.push(Path::new(&pf).join("cloudflared").join(name));
        }
        if let Ok(pf) = std::env::var("ProgramFiles(x86)") {
            cands.push(Path::new(&pf).join("cloudflared").join(name));
        }
    }
    for c in cands {
        if exists(&c) {
            return Some(c);
        }
    }
    which(name)
}

fn which(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        let c = dir.join(name);
        if exists(&c) {
            return Some(c);
        }
    }
    None
}

/// The `node` program, used only to run the `.js` stand-in of the test suite.
fn node_program() -> PathBuf {
    let name = if cfg!(windows) { "node.exe" } else { "node" };
    if let Some(p) = which(name) {
        return p;
    }
    if let Ok(pf) = std::env::var("ProgramFiles") {
        let c = Path::new(&pf).join("nodejs").join(name);
        if exists(&c) {
            return c;
        }
    }
    PathBuf::from(name)
}

impl Tunnel {
    pub fn new() -> Arc<Tunnel> {
        Arc::new(Tunnel {
            st: Mutex::new(St { kill: None, url: None, state: "off", error: None, starting: None, stop_timer: None, gen: 0 }),
        })
    }

    pub fn status(&self) -> Value {
        let s = lock(&self.st);
        json!({ "available": find().is_some(), "state": s.state, "url": s.url, "error": s.error })
    }

    pub fn url(&self) -> Option<String> {
        lock(&self.st).url.clone()
    }

    pub fn available(&self) -> bool {
        find().is_some()
    }

    pub async fn start(self: &Arc<Self>, port: u16) -> Res<String> {
        let starting = {
            let mut s = lock(&self.st);
            if let Some(t) = s.stop_timer.take() {
                t.abort();
            }
            if let (Some(u), Some(_)) = (&s.url, &s.kill) {
                return Ok(u.clone());
            }
            if let Some(f) = &s.starting {
                f.clone()
            } else {
                let Some(bin) = find() else {
                    s.state = "missing";
                    return Err(AppError::new("cloudflared is not installed"));
                };
                s.state = "starting";
                s.error = None;
                s.gen += 1;
                let gen = s.gen;
                let args = ["tunnel".to_string(), "--no-autoupdate".into(), "--url".into(), format!("http://127.0.0.1:{port}")];
                let is_js = bin.extension().is_some_and(|e| e.eq_ignore_ascii_case("js"));
                let mut cmd = if is_js {
                    let mut c = tokio::process::Command::new(node_program());
                    c.arg(&bin);
                    c
                } else {
                    tokio::process::Command::new(&bin)
                };
                cmd.args(&args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
                #[cfg(windows)]
                cmd.creation_flags(0x0800_0000); // no console window
                let child = match cmd.spawn() {
                    Ok(c) => c,
                    Err(e) => {
                        s.state = "error";
                        s.error = Some(e.to_string());
                        return Err(AppError::new(e.to_string()));
                    }
                };
                let kill = CancellationToken::new();
                s.kill = Some(kill.clone());
                let (tx, rx) = oneshot::channel::<Result<String, AppError>>();
                let fut: Starting =
                    async move { rx.await.unwrap_or_else(|_| Err(AppError::new("The tunnel program stopped unexpectedly."))) }
                        .boxed()
                        .shared();
                s.starting = Some(fut.clone());
                let me = self.clone();
                tokio::spawn(async move { me.run(child, kill, gen, tx).await });
                fut
            }
        };
        starting.await
    }

    async fn run(
        self: Arc<Self>,
        mut child: tokio::process::Child,
        kill: CancellationToken,
        gen: u64,
        tx: oneshot::Sender<Result<String, AppError>>,
    ) {
        let (lines_tx, mut lines) = mpsc::unbounded_channel::<String>();
        if let Some(o) = child.stdout.take() {
            let t = lines_tx.clone();
            tokio::spawn(async move {
                let mut l = BufReader::new(o).lines();
                while let Ok(Some(line)) = l.next_line().await {
                    if t.send(line).is_err() {
                        break;
                    }
                }
            });
        }
        if let Some(e) = child.stderr.take() {
            let t = lines_tx.clone();
            tokio::spawn(async move {
                let mut l = BufReader::new(e).lines();
                while let Ok(Some(line)) = l.next_line().await {
                    if t.send(line).is_err() {
                        break;
                    }
                }
            });
        }
        drop(lines_tx);
        let mut tx = Some(tx);
        let mut done = false;
        let timeout = tokio::time::sleep(Duration::from_secs(40));
        tokio::pin!(timeout);
        loop {
            tokio::select! {
                line = lines.recv() => {
                    let Some(line) = line else {
                        // both output pipes closed; wait for the exit below
                        let _ = child.wait().await;
                        break;
                    };
                    if !done {
                        if let Some(c) = RE_URL.captures_iter(&line).find(|c| !c[1].eq_ignore_ascii_case("api")) {
                            done = true;
                            let url = c[0].to_string();
                            let mut s = lock(&self.st);
                            if s.gen == gen {
                                s.url = Some(url.clone());
                                s.state = "on";
                                s.starting = None;
                            }
                            drop(s);
                            if let Some(t) = tx.take() { let _ = t.send(Ok(url)); }
                        }
                    }
                }
                _ = child.wait() => { break; }
                _ = &mut timeout, if !done => {
                    done = true;
                    self.fail(gen, "The tunnel did not come up in time. Check your internet connection.", &mut tx);
                    let _ = child.start_kill();
                }
                _ = kill.cancelled() => {
                    let _ = child.start_kill();
                    let _ = child.wait().await;
                    break;
                }
            }
        }
        let was = done;
        let mut s = lock(&self.st);
        if s.gen == gen {
            s.kill = None;
            s.url = None;
            if was {
                s.state = "off";
            }
        }
        drop(s);
        if !was {
            self.fail(gen, "The tunnel program stopped unexpectedly.", &mut tx);
        }
    }

    fn fail(&self, gen: u64, msg: &str, tx: &mut Option<oneshot::Sender<Result<String, AppError>>>) {
        let mut s = lock(&self.st);
        if s.gen == gen {
            s.state = "error";
            s.error = Some(msg.to_string());
            s.starting = None;
            if let Some(k) = s.kill.take() {
                k.cancel();
            }
        }
        drop(s);
        if let Some(t) = tx.take() {
            let _ = t.send(Err(AppError::new(msg)));
        }
    }

    pub fn stop(&self) {
        let mut s = lock(&self.st);
        if let Some(t) = s.stop_timer.take() {
            t.abort();
        }
        if let Some(k) = s.kill.take() {
            k.cancel();
        }
        s.url = None;
        s.state = "off";
        s.starting = None;
    }

    pub fn stop_later(self: &Arc<Self>, ms: u64) {
        let me = self.clone();
        let mut s = lock(&self.st);
        if let Some(t) = s.stop_timer.take() {
            t.abort();
        }
        s.stop_timer = Some(tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(ms)).await;
            me.stop();
        }));
    }

    pub fn cancel_stop(&self) {
        if let Some(t) = lock(&self.st).stop_timer.take() {
            t.abort();
        }
    }
}
