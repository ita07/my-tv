# AGENTS.md

Instructions for AI coding agents working in this repository. People: start with [README.md](README.md).

## What this is

My TV is a desktop IPTV player for Windows: a local HTTP server written in Rust, shown in a Tauri v2 window. The page
is plain HTML, CSS and ES modules. Users bring their own playlist; the project ships no channels or content.

| Path | What is there |
| --- | --- |
| `tauri/core/` | `my-tv-core`: the whole server (catalog, guide, proxy, recordings, casting, sharing) |
| `tauri/server/` | `my-tv-server`: the same server without a window, used by the tests |
| `tauri/app/` | `my-tv`: the Tauri window, tray, single instance, start with Windows |
| `tauri/core/assets/viewer.html` | the page a share guest sees |
| `tauri/core/src/remote.rs`, `remotelist.rs` | the phone remote: its listener and commands, and what the phone may see and play |
| `tauri/core/assets/remote.html` | the page the phone opens (the PC's side of it is `web/js/tvremote.js`) |
| `web/` | the app's pages. No build step. `web/vendor/` is third-party code: do not edit it |
| `tests/` | black-box test suites and mock providers |
| `tauri/verification/` | manual checks of the page and the packaged app (each script's header says how), screenshots |
| `docs/` | images used by the README |

Read [tauri/TECHNICAL-NOTES.md](tauri/TECHNICAL-NOTES.md) before changing the server or the window. It has the module
map, the design decisions, and what has not been verified.

## Build and check

Needs Windows, stable Rust (MSVC toolchain) and Node.js (only to run the tests and scripts; CI uses version 20).

```powershell
cd tauri
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test -p my-tv-core
cargo build --release -p my-tv-server
cd ..
node tests/run.js
```

- `node tests/run.js` must end with `ALL SUITES PASSED`. It runs the release binary, so build first. To run some
  suites only: `node tests/run.js --only api,share` (suites: `api`, `cast`, `share`, `forever`, `remote`).
- Release builds compile `web/` into the exe, so rebuild after changing anything there.
- Installer and portable exe: `powershell -File tauri/scripts/package.ps1`. It needs
  `cargo install tauri-cli --version "^2" --locked`, and it empties `tauri/dist/` first.
- After changing dependencies: run `cargo deny check` in `tauri/`, then `node tauri/scripts/gen-notices.js` from the
  root to regenerate `THIRD-PARTY-NOTICES.md`.

## Safety rules

- **Use a scratch data folder.** Without `DATA_DIR`, the server reads and writes the real `%APPDATA%\My TV`, which
  holds the user's provider login. Set `DATA_DIR` to an empty temporary folder for every run by hand, and never commit
  or print the contents of a real one.
- **Never open a real public tunnel from a test or a trial run.** Set `CLOUDFLARED` to the full path of
  `tests/mock/fake-cloudflared.js`, or share to "This PC only".
- **Use the mock providers** in `tests/mock/`, not a real provider.
- **Do not send anything to a real TV** on the network unless asked. `tests/mock/dlna-tv.js` stands in for one.
- **Do not stop a running My TV you did not start.** The app is single-instance, so starting your build while another
  copy runs only brings up that copy.
- Do not commit, push, tag or publish unless asked. Pushing a `v*` tag publishes a release.

## Keep these as they are

Each of these looks like something to simplify, but has a reason:

- **The request guard** (`guard` in `tauri/core/src/routes.rs`): a loopback `Host` header, no cross-site requests, and
  a per-run token for `/api/*`, `/p`, `/s` and `/rec`. `/api/boot` hands out that token, so the first two checks are
  what protect it.
- **The listeners stay narrow.** The share listener binds to `127.0.0.1` and serves only `/v/<random key>/...`. The
  cast listener answers private network addresses only and serves only the stream being cast. Neither may expose the
  app, the playlist or the provider login. The phone remote has a port of its own (8790 by default, another free port
  when that is busy; `REMOTE_PORT` overrides the default) and listens only while switched on. It answers private
  network addresses only and needs its key for everything but the page itself. From the lists it gives only what the
  remote page needs (names, ids, logos, saved places, lengths and episode numbers). It may not expose the app, the
  playlist's link or file, or the provider login.
- **`tauri/core/src/rawhttp.rs`** writes HTTP by hand because a real Samsung TV showed an error with hyper's answers.
  Do not replace it with hyper.
- **The page cannot call Tauri commands**: no `invoke`, no capabilities.
- **`panic = "unwind"`**, so that one bad request does not end the app.
- **The `db.json` format and the PIN hash parameters** (`tauri/core/src/store.rs`): existing data depends on them.
- **No external programs** such as ffmpeg. `cloudflared` is optional and not bundled.

## Conventions

- The version number is in three places: `tauri/Cargo.toml`, `tauri/app/tauri.conf.json` and the `/api/boot` answer in
  `tauri/core/src/routes.rs`. A release tag must be `v` plus the version in `tauri.conf.json`.
- When behaviour changes, update `tauri/TECHNICAL-NOTES.md`, and say there what you did not verify.
