//! Headless My TV server: the same HTTP server the desktop app embeds, without a window.
//! Reads PORT, HOST, DATA_DIR, USER_AGENT, CAST_PORT, SHARE_PORT and CLOUDFLARED from the environment.
use my_tv_core::{install_panic_hook, start, Config};

#[tokio::main]
async fn main() {
    install_panic_hook();
    let mut cfg = Config::from_env();
    // An explicitly requested port must be free; only the default port may fall back to another one.
    cfg.fallback = std::env::var("PORT").is_err();
    match start(cfg).await {
        Ok(run) => {
            println!("My TV is running at {}", run.url());
            if run.host != "127.0.0.1" && run.host != "localhost" && run.host != "::1" {
                println!("Listening on your network. Only do this on a network you trust.");
            }
            let _ = tokio::signal::ctrl_c().await;
            run.shutdown();
        }
        Err(e) => {
            eprintln!("{}", e.message);
            std::process::exit(1);
        }
    }
}
