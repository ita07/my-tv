# Technical notes

How My TV is built, how it was checked, and what was not. Where a line says "not verified", that is exactly what it
means: it was not tested, so nothing is claimed about it.

## Layout

Crates: `tauri/core` (`my-tv-core`, library: the whole server), `tauri/server` (`my-tv-server`, headless binary used by
the tests), `tauri/app` (`my-tv`, the Tauri shell). The app starts the server in-process on `127.0.0.1` and its window
loads `http://127.0.0.1:<port>/`, like a browser would. No custom protocol, no `invoke`, no capabilities for the page.

| Module (`tauri/core/src/`) | What it does |
| --- | --- |
| `lib.rs`, `routes.rs`, `resp.rs`, `error.rs`, `assets.rs` | routing, guard (Host / `sec-fetch-site` / token), static files embedded with `rust-embed` |
| `util.rs`, `js.rs` | upstream fetch (manual redirects, per-host gate, retries, gzip/deflate), JavaScript-semantics helpers (truthiness, `Number()`, `parseFloat`, `encodeURIComponent`, `URLSearchParams`) |
| `store.rs` | `db.json` (key order preserved), debounced save, scrypt PIN, lockout |
| `catalog.rs`, `catalog_api.rs` | streaming JSON parse of Xtream lists (no giant value tree), M3U parser, 12 h cache with stale fallback |
| `epg.rs` | streaming XMLTV parser, rolling window |
| `proxy.rs` | `/p` and `/s`, Range, HLS playlist rewriting |
| `record.rs` | recordings (plain + HLS), `/rec` with ranges |
| `cast.rs`, `rawhttp.rs` | SSDP on every LAN interface, SOAP, cast listener (default 8788) |
| `castlive.rs`, `castfile.rs`, `castlog.rs` | what a cast sends: a live stream, or a film or episode (both reconnect to the provider); `cast.log` |
| `remote.rs` | phone remote listener (default 8790, off until switched on): its guard and commands, `remote.json`, the QR code |
| `remotelist.rs` | what the phone may see and play: favourites, "Continue watching", search, episodes, PIN locks, logos |
| `share.rs` | hub + HLS relay + share listener (default 8789) |
| `tunnel.rs` | `cloudflared` child process; **not bundled** |

The guest page is `tauri/core/assets/viewer.html` and the phone's page is `tauri/core/assets/remote.html` (both
embedded with `include_str!`). The app's own pages are `web/` (embedded with `rust-embed`); the PC side of the phone
remote is `web/js/tvremote.js`. `tests/` holds the 301 black-box checks: build `my-tv-server`, then run
`node tests/run.js`.

## Design decisions

1. **`panic = "unwind"` in the release profile.** A bug in one request must not end the whole app. A panic ends only
   the task it happened in and is logged as `[error] ...`; with `abort` the whole app would exit.
2. **The cast listener (port 8788) is not hyper.** hyper lowercases every header name and adds `content-length: 0` to
   an empty HEAD answer, and a real Samsung (7 Series UE43RU7092) showed an error on the TV with the hyper version.
   So the cast listener has its own small HTTP/1.1 loop (`core/src/rawhttp.rs`) that writes answers by hand: the DLNA
   headers first (`transferMode.dlna.org` and `contentFeatures.dlna.org` in exact case), then the rest, then `Date`,
   `Connection`, `Keep-Alive`, then the length or `Transfer-Encoding: chunked`. A POST with a body is not kept alive
   (a TV never sends one). Everything else (main server on 8787, share listener on 8789, phone remote on 8790) is
   hyper with lowercase header names.
3. **Provider connections are HTTP/1.1 only**, and the system proxy is ignored.
4. **Cache file names** for the catalog cache sanitise the list `type` (path traversal hardening).
5. **Provider fields that should be text but arrive as numbers** (a channel name, a category name, an EPG id) are sent
   on as text. Other odd shapes (missing ids, `null`, text numbers, arrays) are read the way JavaScript would read them
   (see `js.rs`).
6. **Tunnel**: `cloudflared` is searched in `CLOUDFLARED`, `tools\` next to the exe, WinGet links, Program Files, PATH.
   A `.js` path in `CLOUDFLARED` (used by the tests' stand-in) is run with `node` found on PATH or in
   `%ProgramFiles%\nodejs`. The tunnel child is started without a console window.
7. **`/api/link` returns the full provider URL including the username and password.** The "Copy link, paste into
   VLC" button needs it, so anyone given that link gets the provider login too.
8. **Data folder**: default is `%APPDATA%\My TV`; `DATA_DIR` wins. `db.json` and `lists\` are the whole state: copy
   them to move to another computer.
9. **The window is a WebView2** inside Tauri. The playback stack (hls.js, mpegts.js in a worker, native `<video>`) runs
   in the page.
10. **Window behaviour added by the shell**: single instance, tray icon, close hides to tray (with a one-time notice),
    optional "Start with Windows" (launches with `--hidden`, i.e. straight into the tray), window size/position
    remembered, external links open in the default browser.
11. **Small behaviours at the edges** (only reachable with hand-made requests, none used by the web page):
    - A request body over the limit (5 MB for JSON) answers `413 {"error":"Request too large"}`.
    - `GET /%00` answers 404 "Not found".
    - `HEAD` for a static file or a stream answers with a `content-length`.
12. **A live cast outlives the provider's connection.** Providers close, break or stall long connections, and passing
    that straight to the TV ends the cast. For a live channel (`core/src/castlive.rs`) the TV's answer stays open: when
    the provider's connection ends, or sends nothing for 8 s, it is opened again and the data is appended, in whole
    MPEG-TS packets so that the two join cleanly. Connections shorter than 10 s and failed attempts count against the
    provider; five in a row end the cast. Only the TV's newest connection for a cast reconnects, so that a provider
    allowing one connection does not make two of them push each other out. The answer has no length, and the TV's
    `Range` header is not passed on. Stop, and a new cast to the same TV, end the old stream. HLS playlists are
    forwarded as before.
13. **`cast.log`** in the data folder says for each cast when it started, when the TV connected and hung up, how each
    provider connection ended, how reconnecting went, and when the TV said it had stopped by itself. It holds TV names,
    titles and fixed wording: no addresses and no error texts, so no login. Times are GMT. Past 512 KB it starts over
    and keeps the one before as `cast.old.log`.
14. **Error texts carry no provider address**, because the address holds the username and password. A request error
    names the address it failed on, so it is removed (`without_url`) wherever one becomes text (`util.rs`). Share
    guests are told nothing about a provider failure: `/v/<key>/status` has no error field and a failed HLS request
    gets a fixed line. The person sharing still sees what went wrong.
15. **A film or episode being cast is resumed by position** (`core/src/castfile.rs`). The TV is promised the length the
    provider gave; when the connection closes, breaks or sends nothing for 8 s before that, the rest is asked for with
    `Range` from the byte where it stopped and appended to the same answer. Only a `206` that starts exactly there, for
    a file of the same size, is joined on; otherwise the TV's connection is ended short. A connection that brought less
    than 256 KB, and a failed attempt, count against the provider; five in a row end it. As for live, only the newest of
    the TV's requests reconnects. The in-app player needs none of this: the browser engine asks again by itself, which
    is why a dropped connection shows only when casting.
16. **The page asks the TV what it is doing** every 5 s while casting (`/api/cast/status`: `GetTransportInfo` and, for
    films, `GetPositionInfo`). "Stopped" counts only twice in a row, and before the TV has reported playing only after
    30 s; no answer counts as nothing. When it counts, the player offers **Cast again** (from the last reported place)
    and **Watch here**. The reported place also updates "Continue watching". After a cast from the middle, reported
    places are ignored until the TV has reported one there (up to 15 s short of it), so that a jump that failed does not
    overwrite the saved place with one near the start.

    A cast from the middle is taken there by `Seek`. The TV allows that only when the description sent with the cast
    (`CurrentURIMetaData`) says the file can be skipped through: `DLNA.ORG_OP=01` in the fourth field of
    `protocolInfo`, not only on the HTTP answer that carries the file. Measured on the owner's Samsung (UE43RU7092) with
    an MKV episode: without it, the TV listed only Pause and Stop as allowed and answered `Seek` with error 701; with
    it, the TV listed Seek too and was at the new place 3 s later. Films and episodes get it; live channels are
    described as before.

    The `Seek` is sent once the TV says it is playing, which took the Samsung about 4 s (earlier versions sent it after
    2.5 s). The server looks once a second for 60 s. A `Seek` the TV refuses is sent again; one it accepts without
    getting there is sent twice more, 8 s apart, unless it reports no position at all. `cast.log` says where the cast
    was to carry on from and whether the TV got there.
17. **The phone remote has a listener of its own** (`core/src/remote.rs`), rather than a wider door on an old one. The
    app's listener has `/api/link`, which answers with the provider login, so it stays on `127.0.0.1`; the cast
    listener is written by hand for TVs and serves only the stream being cast. The remote listens on port 8790
    (`REMOTE_PORT` overrides; any free port if that is taken), only while it is on, also after a restart. It answers
    private network addresses only, and only when `Host` is such an IPv4 address, so that a tunnel or a DNS name
    pointed at it gets nowhere. Everything but the page needs the key in the `x-key` header: 128 bits, compared in
    constant time; the QR address carries it after `#`, so it is never part of a request line. There are no CORS
    headers, a body is at most 4 KB, and the switch and key are checked again once the body has arrived. Both are in
    `remote.json` in the data folder; **Forget all phones** makes a new key. Besides the page there are only
    `GET /api/hello`, `tvs`, `now`, `favorites`, `recent`, `search` and `series`, and `POST /api/play` and
    `/api/control`. The phone sends ids, never an address.
18. **What the phone is not given** (`core/src/remotelist.rs`, `remote.rs`). While a PIN is set, locked categories are
    in no list and nothing from them can be played, **Play again** included. Something locked that is on the TV anyway
    is shown as "Playing from the PC", as is anything whose category cannot be told from the lists in memory while
    that kind has a lock (the provider is not asked for this). The playlist's name is replaced by "Playlist" for an
    uploaded file, and for a name that holds the host, username or password. Of the errors, only My TV's own and the
    TV's words reach the phone; the rest become fixed text. A kind (channels, films or series) that an Xtream provider
    does not give is left out of search, favourites and "Continue watching"; it is an error only when none of the
    kinds asked for loads.
    Logos load from their own addresses, as on the PC, so one can name the provider's host. Only `http:`, `https:` and
    `data:` addresses are passed on, and none with a login before the host or holding a known username or password.
    Known are: an Xtream account's; those in a link as `username=`/`user=` and `password=`/`pass=` (in lower case) or
    before the host; and, for a logo in any M3U playlist, those in the path of that item's own stream (for a series,
    its first episode's), when the whole path is `[/live|/movie|/series]/<user>/<pass>/<number>[.ext]`. A username or
    password under 4 characters counts in a logo address only as a whole path piece or query value, and in a
    playlist's name only as a whole word. Not recognised: a login elsewhere in a link's path (the name can then show
    it), and one that a stream carries in any other shape, such as in its query or under a further folder (the logo
    can then show it).
19. **The PC page stays the only writer of favourites and history.** It saves them as one block (`PUT /api/state`), so
    anything the server wrote by itself would be lost at the page's next save. While the remote is on, or a phone cast
    is still running (and once when the page loads), the page asks `/api/cast/now` every 3 s (`web/js/tvremote.js`).
    For each new phone cast it lets go of its own playback: a cast to that TV is dropped without telling the TV (one
    still on its way from the PC is looked at once it has arrived), and local playback stops, keeping a film's place;
    recordings, shares and casts to other TVs carry on. It adds the "Continue watching" entry for a film or episode of
    the active playlist, and shows a chip with **Stop**. It also asks `/api/cast/status` every 5 s for every phone
    cast, and saves a film's or episode's place from the answer, but only while the playlist it was cast from is still
    the active one and, for a series, the saved entry is still that episode. Live channels are asked about too: that
    question is what counts the TV's "stopped" answers, so it is how an ended cast is noticed. A player in cast mode
    that finds another cast, or none, on its TV leaves cast mode and starts nothing. A cast is listed from the moment
    it is being sent, so the PC can let go even though the TV then refuses it.
20. **Two sides can send to one TV** (`core/src/cast.rs`). `play` and `status` answer with the cast's key.
    `POST /api/cast/control` takes an optional `cast` key: with another cast of ours on that TV nothing is sent and the
    answer is `{"ok":true,"stale":true}`. Each TV has a turn (an async lock), held by `control` for its check and
    action, and by `play` from its `Stop` until the TV has the new cast or has refused it, so a control waits for a
    cast being sent to that TV. Both run on a task of their own, so that a phone or page that goes away meanwhile does
    not leave the TV with half a command. A refused cast is forgotten and its stream cancelled, and the `Seek` that
    follows a cast from the middle is sent only if that cast is still there. The phone can control only a TV that has
    something from My TV on it, and its asking does not count towards "stopped twice in a row" (decision 16). A TV
    added by its address stays in the list while My TV runs, and so does a TV with something cast to it.

## What the shell does

- Window "My TV", icon from `web/icons`, minimum 900x600, size/position remembered (`tauri-plugin-window-state`,
  without the "visible" flag so that starting hidden stays possible). The window is built hidden, put at its
  remembered size and place, and shown once the page has loaded (or after 5 s at the latest), so it never appears at
  the default size and then jumps to the saved one.
- Single instance (`tauri-plugin-single-instance`): a second launch shows and focuses the first window.
- Tray (`tray-icon`): left click opens; menu **Open My TV**, **Start with Windows** (check box), **Quit**.
  Quit stops the share sessions, the tunnel child and the recordings, flushes `db.json`, then exits.
- Autostart (`tauri-plugin-autostart`): off by default, writes the `HKCU\...\Run` entry with `--hidden`.
- Navigation guard: only `127.0.0.1:<port>` stays in the window; anything else goes to the default browser
  (`tauri-plugin-opener`, called from Rust, not exposed to the page).
- Capabilities: none. The page cannot call any Tauri command. Plugins are used from Rust only.
- WebView2: `downloadBootstrapper` (installer fetches the runtime if missing). The portable exe needs it present.

## Page fixes (`web/`)

All found by the owner while using the app.

- **`web/js/live.js`: favouriting a channel no longer redraws everything.** Every favourite rebuilt the whole
  category list twice (once in `fav()`, once from the `fav` event) and then re-created every visible row
  (`vl.refresh()`, which also re-created every logo image and fetched the guide again). With a big playlist that
  froze the page: about 120 to 150 ms per click with 1000 categories on a fast PC, so clicking a few channels in a row
  lagged for a second or more on slower machines. Now only the clicked row's heart and the Favorites number change
  (about 0.3 ms per click). The cost was in the page, not the server. Checked with
  `tauri/verification/ui/fav-check.js` (count, dropdown text, hearts, saving, the Favorites category, the `F` key)
  against the headless server.

- **`web/js/ui.js` and `web/js/share.js`: the Share dialog now works in fullscreen.** Fullscreen is done on the player
  element, and the browser draws only that element then. Dialogs and notices were added to the end of the page, so
  they were opened out of sight (every click on Share opened another one) and all appeared when fullscreen ended.
  Dialogs and notices are now added inside the fullscreen element and move back when it ends, and the share dialog can
  only be opened once at a time. Checked in the packaged app with `tauri/verification/ui/share-fullscreen-check.js`
  (real mouse clicks through WebView2; screenshot: `tauri/verification/share-in-fullscreen.png`). `web/styles.css`
  got one line so the mouse pointer stays visible over a dialog on the fullscreen player.

- **`web/js/ui.js`, `web/js/player.js`, `web/styles.css`: fullscreen no longer lays out the whole page at every size
  step.** On the way to fullscreen the page is resized three times, and the page behind the player (channel list,
  categories) was laid out again each time. On a big list that was the delay between pressing Fullscreen and the
  picture filling the screen. Now, while an element is fullscreen, everything outside its branch of the page gets
  `content-visibility: hidden` (marked with `data-fs-skip`) and is drawn again when fullscreen ends. Measured in the
  packaged app on the big mock list (100,000 channels, 1,000 categories): the window itself is fullscreen after about
  25 ms either way, but the page took 400 to 600 ms to fill it (layout 165 to 355 ms and style calculation 150 to 180 ms
  per press); now 56 to 112 ms (layout 2 to 4 ms, style 11 to 15 ms), and leaving fullscreen takes about 100 ms.
  On the small mock list it was already about 50 ms. The one second the owner sees on a real list was not measured on
  that list (see "Not verified"). Measured with `tauri/verification/ui/fullscreen-timeline.js` (window size from Windows,
  page size and browser work from DevTools, on one clock).

- **`web/js/epg.js`: the channel list no longer redraws over and over while the guide is loading.** While the server
  answered "loading", the page told every screen to update on every answer. The channel list redrew itself (rows and
  logos created again, which looks like flashing) and that redraw asked for the guide again right away, so it looped
  about twice a second until the guide was ready. The server answers "loading" at once while it parses the guide, so
  the loop ran freely for as long as the guide took. Now the screens are told once when loading starts and again when
  the guide arrives, and the page asks again every 3 seconds. Measured in the packaged app on the big mock list:
  16 redraws in 40 s (2 to 3 per second for the first 7 s, 13 guide requests) before; 4 redraws in 30 s (the first
  draw and the guide arriving, 4 guide requests) after. `tauri/verification/ui/list-flash-check.js`.

- **`web/js/app.js`: the "My TV cannot reach its server" message** now says "Start My TV again, then reload this page."

## Results

### Test suites (`node tests/run.js`)

| Server | api | cast | share | forever | remote | Result |
| --- | --- | --- | --- | --- | --- | --- |
| Rust headless (`my-tv-server.exe`, release) | 44 | 90 | 50 | 9 | 115 | ALL SUITES PASSED (308 checks) |

`cargo fmt --check` and `cargo clippy --workspace --all-targets -- -D warnings` are clean; `cargo test -p my-tv-core`
passes its 4 unit tests; `cargo deny check` reports advisories, bans, licenses and sources ok.

### Size and memory

| File | Size |
| --- | --- |
| `My-TV_1.0.0_x64-portable.exe` (the app, no install) | 12.61 MiB (13,219,840 bytes) |
| `My-TV_1.0.0_x64-setup.exe` (NSIS, per user, no admin rights) | 3.42 MiB (3,581,750 bytes) |
| `my-tv-server.exe` (headless, used by the tests) | 6.33 MiB |

Both Windows files are unsigned. SHA-256 values are written to `tauri/dist/SHA256SUMS.txt` by
`tauri/scripts/package.ps1`. The full click-through in the packaged app (next section) was done on an earlier build
than the final exe; the final exe got a start-up smoke test (window "My TV", server answers on its port, `/api/boot`
and `/` return 200, stops cleanly). The page and window changes made later were each checked as described above.

Memory on the heavy mock (`tests/mock/mock2.js`: 100,000 live channels, 5,000 movies and series shown, a 10,000
channel EPG), scratch data folder, working set read from the headless server after loading everything once:

| | Rust headless |
| --- | --- |
| idle, just started | 6 MB |
| first live catalog (7.6 MB response) | 888 ms |
| live catalog again (memory cache) | 78 ms |
| EPG ready | 4.6 s |
| working set after all of it (peak) | 138 MB |

The packaged app idles at about 45 MB for `my-tv.exe` plus about 350 MB for the six `msedgewebview2.exe` processes
WebView2 starts (about 390 MB in total; the WebView2 part belongs to Windows, not to the app).

### Verified in the packaged app (real WebView2 158, driven through the DevTools protocol and real mouse input)

Window title and icon; server on 8787; adding a playlist; live HLS (hls.js); live MPEG-TS (mpegts.js in its worker,
a whole finite stream played to its end); fullscreen in and out; picture-in-picture in and out; mini player on the
Guide tab that keeps playing and "Back to Live TV" resuming the same stream; a movie through `/s` with range
requests; "Copy link"; recording a stream and playing the recording back; sharing "This PC only" with a viewer page
playing in a browser, the Sharing tab, and stopping it (the link then answers 404); sharing "Free public link" with
the stand-in `cloudflared` (the tunnel child belongs to the app); **Quit from the tray stops that child**; close
hides to the tray with the one-time notice; a second launch only shows the first window; tray click, tray menu, the
"Start with Windows" check box writing and removing the `HKCU\...\Run` value (`--hidden`); window size and position
restored after a restart; an external link leaving the window for the default browser.
Installer: silent install into a scratch folder, shortcuts and uninstall entry created, silent uninstall removed
them. Screenshots are in `tauri/verification/`.

### Verified on a real TV

Samsung 7 Series (UE43RU7092), same LAN, casting from the packaged app: it plays. Getting there took two fixes,
neither in the casting logic itself:

1. **Windows Firewall.** The first try failed with "The TV did not answer". The PC's network was marked *Public* and
   the prompt for the new exe had left a Public **Block** rule for it, so the TV could not fetch the stream from
   port 8788. Setting the network to Private fixed it (README: "The TV did not answer"). The TV itself answered
   read-only SOAP queries in about 5 ms, so it was reachable; what failed was fetching the stream.
2. **How the cast listener answers.** With the network Private the TV accepted the cast but showed an error when it
   fetched the stream. hyper lowercases header names and adds `content-length: 0` to an empty HEAD answer. The cast
   listener now writes its answers by hand (design decision 2), and the TV plays.

Carrying on from a saved place also works on that TV: the owner reported that it jumps, and `cast.log` had an episode at
its place 7 s after the cast started. The owner then reported that a film resumes too. It did not until the description
sent with the cast said the file can be skipped through (design decision 16). `cast.log` also shows pause, resume and
stop being sent to that TV from the app.

The owner tried the phone remote on a real phone with that TV and reported that it works. Which phone and browser, and
which of its functions were tried, was not recorded.

### Verified with a real Cloudflare tunnel

Sharing through "Free public link (Cloudflare)": the owner tested it and reported that it works. Which build, viewer
device and network were used was not recorded.

## Not verified

None of this was checked, so none of it is claimed:

- **A real provider.** Everything ran against the mock providers in `tests/mock/`. Real providers differ (slow
  lists, odd headers, connection limits, redirects across hosts).
- **Fullscreen and list flashing on the owner's real list.** Both fixes were measured on the big mock list only. How
  long the owner's real guide takes to load, and the full one second seen on the real list and stream, were not measured.
- **Other TVs.** Casting was confirmed on one real TV only (see "Verified on a real TV"). LG, Sony and other Samsung
  models are untested.
- **Reconnecting a cast on a real TV.** The mock provider's closed, broken and silent connections are reconnected and
  the joined stream is a clean run of packets. Whether a TV plays through the join without a glitch (timestamps may
  jump, or a few seconds may repeat) is not known, nor whether dropped connections are what ended the owner's casts.
  `cast.log` is there to find that out.
- **Films and episodes on a real TV.** The reconnect, the status questions and the two new buttons were checked against
  the mock provider and mock TV only (the buttons in a Chromium browser pane, not in the packaged window). Not known:
  whether a real provider resumes by `Range`, what a real TV answers while paused (its answers while playing and
  stopped were read once), and how often it opens more than one request at once.
- **macOS and Linux.** Only Windows 10 x64 was built and run.
- **The released installer, and parts of the released exe.** `ci.yml` and `release.yml` have run on GitHub and passed.
  The portable exe that GitHub built for `v1.0.0` was run (a copy with another app id, mock provider, empty data
  folder): start, playlist, guide, live playback, recording, sharing to "This PC only" with a guest in a second browser,
  and a movie range request all worked. The installer was not installed, and tray Quit, casting, a real tunnel and
  SmartScreen were not tried with that build. The files GitHub built for `v1.0.1`,
  `v1.0.2` and `v1.1.0` were not run.
- **A machine without WebView2.** The installer's bootstrapper path was not exercised; the portable exe needs the
  runtime to be installed.
- **Code signing.** The exe and the installer are unsigned, so Windows SmartScreen will warn ("More info", "Run
  anyway"). The README says so.
- **Long runs.** No multi-hour or multi-day soak test of the packaged app, only the `forever` suite on the server.
- **Autoplay without a click** after "Start with Windows" (a WebView2 policy question), and the app starting
  hidden at an actual Windows sign-in.
- **The portable exe on a clean machine** (it was run on the machine it was built on).
- **The phone remote on real devices.** Only the owner's own try is known (see "Verified on a real TV"). iOS Safari and
  Android Chrome were not each checked, and whether the QR code was scanned with a camera was not recorded. The page was
  otherwise tried in a desktop browser at phone size, against the mock TV.
- **The phone remote in the app.** How fast the PC reacts while the window is hidden in the tray (the browser engine
  slows a hidden page's timers) was not measured, and whether Windows shows a firewall prompt for the remote's port is
  not known.
- **A provider that allows one connection.** The PC lets go only when it next asks (every 3 s, possibly later while
  hidden), so the TV may ask for the stream while the PC still holds the connection.
- **Parts of a takeover.** True fullscreen and picture-in-picture during a takeover were not tried, nor the remote's
  dialog over a fullscreen player, nor the messages for when no network address is found. The PC page's takeover
  behaviour has no automated test; it was checked by hand in a browser against the mock TV.
- **Two TVs.** There is one mock TV. That a cast to a second TV is left alone was judged by reading the code only. So
  was two TVs playing two episodes of one series, where the PC's cast can save its place under the phone's episode.
- **A TV that answers Play with an error but plays anyway** would now have its stream cancelled. Whether any TV does
  that is not known.
