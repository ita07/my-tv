//! My TV core: the local HTTP server behind the desktop app.
//!
//! Everything (catalog, guide, proxy, recordings, casting, sharing, the phone remote) lives here; the headless binary
//! `my-tv-server` and the Tauri window both embed it.
pub mod assets;
pub mod cast;
pub mod castfile;
pub mod castlive;
pub mod castlog;
pub mod catalog;
mod catalog_api;
pub mod epg;
pub mod error;
pub mod js;
pub mod proxy;
pub mod rawhttp;
pub mod record;
pub mod remote;
pub mod remotelist;
pub mod resp;
pub mod routes;
pub mod share;
pub mod store;
pub mod tunnel;
pub mod util;

use crate::error::{AppError, Res};
use crate::routes::AppState;
use axum::body::Body;
use axum::http::Request;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio::task::JoinHandle;

pub const DEFAULT_PORT: u16 = 8787;

#[derive(Clone, Debug)]
pub struct Config {
    pub host: String,
    pub port: u16,
    pub data_dir: PathBuf,
    /// Use another free port when `port` is taken.
    pub fallback: bool,
}

impl Config {
    /// Reads `PORT`, `HOST` and `DATA_DIR`.
    pub fn from_env() -> Config {
        let port = std::env::var("PORT").ok().and_then(|p| p.trim().parse::<u16>().ok()).filter(|p| *p != 0).unwrap_or(DEFAULT_PORT);
        let host = std::env::var("HOST").ok().filter(|h| !h.is_empty()).unwrap_or_else(|| "127.0.0.1".to_string());
        Config { host, port, data_dir: store::default_data_dir(), fallback: true }
    }
}

pub struct Running {
    pub port: u16,
    pub host: String,
    pub state: Arc<AppState>,
    task: JoinHandle<()>,
}

impl Running {
    pub fn url(&self) -> String {
        format!("http://{}:{}", if self.host == "0.0.0.0" { "localhost" } else { &self.host }, self.port)
    }

    /// Stops the listener and everything running in the background (shares, tunnel, recordings).
    pub fn shutdown(&self) {
        self.task.abort();
        self.state.shutdown();
    }
}

/// Logs panics instead of staying silent (a panic only ends the task it happened in).
pub fn install_panic_hook() {
    std::panic::set_hook(Box::new(|info| {
        eprintln!("[error] {info}");
    }));
}

/// Starts the main listener (default 127.0.0.1:8787) and returns once it is accepting connections.
pub async fn start(cfg: Config) -> Res<Running> {
    let state = AppState::new(cfg.data_dir.clone(), cfg.host.clone())?;
    let listener = match TcpListener::bind((cfg.host.as_str(), cfg.port)).await {
        Ok(l) => l,
        Err(e) if e.kind() == std::io::ErrorKind::AddrInUse && cfg.fallback => TcpListener::bind((cfg.host.as_str(), 0)).await?,
        Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => {
            return Err(AppError::new(format!(
                "Port {} is already in use. Is My TV already running? Try PORT={}.",
                cfg.port,
                cfg.port.wrapping_add(1)
            )));
        }
        Err(e) => return Err(e.into()),
    };
    let port = listener.local_addr()?.port();
    state.remote.resume(&state).await;
    let st = state.clone();
    let app = axum::Router::new().fallback(move |req: Request<Body>| {
        let st = st.clone();
        async move { routes::handle(st, req).await }
    });
    let task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    Ok(Running { port, host: cfg.host, state, task })
}
