//! The web app, the guest page and the phone remote's page, embedded in the program (no loose files).
use rust_embed::RustEmbed;

/// `web/` of the repository: the UI and the vendored players.
#[derive(RustEmbed)]
#[folder = "../../web"]
pub struct Web;

/// The page guests see when you share a channel (`tauri/core/assets/viewer.html`).
pub const VIEWER_HTML: &str = include_str!("../assets/viewer.html");

/// The phone remote's page (`tauri/core/assets/remote.html`).
pub const REMOTE_HTML: &str = include_str!("../assets/remote.html");

pub fn mime_for(path: &str) -> &'static str {
    let ext = path.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    match ext.as_str() {
        "html" => "text/html; charset=utf-8",
        "js" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "json" => "application/json",
        "webmanifest" => "application/manifest+json",
        _ => "application/octet-stream",
    }
}
