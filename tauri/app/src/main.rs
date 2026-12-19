//! My TV desktop app: a window around the local My TV server (`my-tv-core`).
//!
//! The server listens on 127.0.0.1 (port 8787, or a free port when that is taken) and the window simply loads
//! that address, the same way a browser would. There is no custom protocol and no IPC, so the page cannot call
//! anything in this process; the window therefore gets no capabilities.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use my_tv_core::{install_panic_hook, start, Config, Running};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt as _};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_window_state::{StateFlags, WindowExt as _};

const NOTICE_FILE: &str = ".tray-notice-shown";

/// What is remembered about the window between runs. Not VISIBLE: starting hidden in the tray must stay possible.
const REMEMBERED: StateFlags = StateFlags::SIZE.union(StateFlags::POSITION).union(StateFlags::MAXIMIZED).union(StateFlags::FULLSCREEN);

/// If the page has not finished loading after this long, show the window anyway.
const REVEAL_AFTER: Duration = Duration::from_secs(5);

/// Shows the main window the first time it is ready. It is built hidden, so that nobody sees it at the default size
/// and then jump to the remembered size, or an empty white window while the page loads.
fn reveal(w: &WebviewWindow, shown: &AtomicBool) {
    if !shown.swap(true, Ordering::SeqCst) {
        let _ = w.show();
    }
}

/// The running server, kept so that Quit can stop the tunnel program, the recordings and the shares.
struct Server {
    run: Running,
    down: AtomicBool,
    data_dir: std::path::PathBuf,
}

impl Server {
    fn shutdown(&self) {
        if !self.down.swap(true, Ordering::SeqCst) {
            // inside the runtime, so that the shutdown code can spawn and abort tasks
            tauri::async_runtime::block_on(async { self.run.shutdown() });
        }
    }
}

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

/// Closing the window keeps My TV running in the tray (downloads, recordings and shares go on). The first time,
/// say so once, so that nobody wonders where the app went.
fn hide_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.hide();
    }
    let Some(server) = app.try_state::<Server>() else { return };
    let marker = server.data_dir.join(NOTICE_FILE);
    if !marker.exists() {
        let _ = std::fs::write(&marker, "1");
        app.dialog()
            .message("My TV is still running in the system tray (next to the clock), so recordings and shares keep going.\n\nClick its icon to open the window again. To close My TV completely, right-click the icon and choose Quit.")
            .title("My TV")
            .kind(MessageDialogKind::Info)
            .show(|_| {});
    }
}

fn quit_app(app: &AppHandle) {
    if let Some(server) = app.try_state::<Server>() {
        server.shutdown();
    }
    app.exit(0);
}

fn main() {
    install_panic_hook();
    let hidden = std::env::args().any(|a| a == "--hidden");

    let app = tauri::Builder::default()
        // a second launch brings the first window back instead of starting another server
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_main(app)))
        .plugin(tauri_plugin_window_state::Builder::default().with_state_flags(REMEMBERED).build())
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, Some(vec!["--hidden"])))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
            let mut cfg = Config::from_env();
            // A port that was asked for explicitly (PORT) must be free; only the default port may fall back to another one.
            cfg.fallback = std::env::var("PORT").is_err();
            let data_dir = cfg.data_dir.clone();
            let run = match tauri::async_runtime::block_on(start(cfg)) {
                Ok(r) => r,
                Err(e) => {
                    app.dialog().message(e.message).title("My TV").kind(MessageDialogKind::Error).blocking_show();
                    std::process::exit(1);
                }
            };
            let (url, port) = (run.url(), run.port);
            app.manage(Server { run, down: AtomicBool::new(false), data_dir });

            let opener = app.handle().clone();
            // Already "shown" when started hidden in the tray: only the tray icon brings that window up.
            let shown = Arc::new(AtomicBool::new(hidden));
            let on_load = shown.clone();
            let win = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(format!("{url}/").parse()?))
                .title("My TV")
                .inner_size(1280.0, 800.0)
                .min_inner_size(900.0, 600.0)
                .center()
                .visible(false)
                .on_page_load(move |w, payload| {
                    if matches!(payload.event(), PageLoadEvent::Finished) {
                        reveal(&w, &on_load);
                    }
                })
                // The window shows My TV only; any other address opens in the default browser.
                .on_navigation(move |u| match u.scheme() {
                    "http" | "https" => {
                        let ours =
                            matches!(u.host_str(), Some("127.0.0.1" | "localhost" | "[::1]")) && u.port_or_known_default() == Some(port);
                        if !ours {
                            let _ = opener.opener().open_url(u.as_str(), None::<&str>);
                        }
                        ours
                    }
                    _ => true,
                })
                .build()?;
            // Put the window at its remembered size and place while it is still hidden.
            let _ = win.restore_state(REMEMBERED);
            if !hidden {
                let (app_handle, late) = (app.handle().clone(), shown.clone());
                std::thread::spawn(move || {
                    std::thread::sleep(REVEAL_AFTER);
                    if let Some(w) = app_handle.get_webview_window("main") {
                        reveal(&w, &late);
                    }
                });
            }
            let handle = app.handle().clone();
            win.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    hide_main(&handle);
                }
            });

            let open = MenuItem::with_id(app, "open", "Open My TV", true, None::<&str>)?;
            let auto = CheckMenuItem::with_id(
                app,
                "autostart",
                "Start with Windows",
                true,
                app.autolaunch().is_enabled().unwrap_or(false),
                None::<&str>,
            )?;
            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &auto, &PredefinedMenuItem::separator(app)?, &quit])?;
            let auto_item = auto.clone();
            let mut tray = TrayIconBuilder::with_id("main").tooltip("My TV").menu(&menu).show_menu_on_left_click(false);
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.on_menu_event(move |app, event| match event.id().as_ref() {
                "open" => show_main(app),
                "autostart" => {
                    // the item has already flipped its check mark; make the system agree, or flip it back
                    let want = auto_item.is_checked().unwrap_or(false);
                    let done = if want { app.autolaunch().enable() } else { app.autolaunch().disable() };
                    if done.is_err() {
                        let _ = auto_item.set_checked(!want);
                    }
                }
                "quit" => quit_app(app),
                _ => {}
            })
            .on_tray_icon_event(|tray, event| {
                if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                    show_main(tray.app_handle());
                }
            })
            .build(app)?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("My TV could not start");

    app.run(|app, event| {
        if let RunEvent::Exit = event {
            if let Some(server) = app.try_state::<Server>() {
                server.shutdown();
            }
        }
    });
}
