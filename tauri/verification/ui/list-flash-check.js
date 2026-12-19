// Counts how often the channel list on the left is redrawn (rows removed and created again) in the packaged app,
// second by second after start-up, on the heavy mock provider (100,000 channels, 10,000-channel guide).
// A list that "flashes" is one that is redrawn over and over.
//   node tauri/verification/ui/list-flash-check.js <path to the portable exe> [seconds]
// The app window appears on screen while this runs.
const { spawn, execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const EXE = process.argv[2];
const SECONDS = +process.argv[3] || 40;
if (!EXE || !fs.existsSync(EXE)) { console.error('usage: node list-flash-check.js <path to the portable exe> [seconds]'); process.exit(2); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PORT = 8877, CDP = 9337;

(async () => {
  const mock = spawn('node', [path.join(__dirname, 'mock-heavy.js')], { stdio: 'ignore' });
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mytv-flash-'));
  const app = spawn(EXE, [], { env: { ...process.env, DATA_DIR: data, PORT: String(PORT), SHARE_PORT: String(PORT + 100), CAST_PORT: String(PORT + 200), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP}` }, stdio: 'ignore' });
  let ws;
  try {
    const B = `http://127.0.0.1:${PORT}`;
    for (let i = 0; i < 60; i++) { try { await fetch(B + '/api/boot'); break; } catch { await sleep(250); } }
    const { token } = await (await fetch(B + '/api/boot')).json();
    for (let i = 0; i < 60; i++) { try { await fetch('http://127.0.0.1:9191/list.m3u'); break; } catch { await sleep(250); } }
    await fetch(B + '/api/sources', { method: 'POST', headers: { 'x-token': token, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Heavy', link: 'http://127.0.0.1:9191/get.php?username=u&password=p' }) });
    let list; for (let i = 0; i < 60; i++) { try { list = await (await fetch(`http://127.0.0.1:${CDP}/json`)).json(); if (list.find((t) => t.type === 'page')) break; } catch {} await sleep(250); }
    ws = new WebSocket(list.find((t) => t.type === 'page').webSocketDebuggerUrl); await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
    let id = 0; const waits = new Map();
    ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && waits.has(d.id)) { waits.get(d.id)(d); waits.delete(d.id); } };
    const send = (method, params = {}) => new Promise((res) => { const i = ++id; waits.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
    const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails.exception || r.result.exceptionDetails)); return r.result.result.value; };
    // from the very start of the page: count rows created per second, and the guide requests
    await send('Page.enable');
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => { window.__t0 = performance.now(); window.__rows = []; window.__epg = [];
      new MutationObserver((ms) => { let n = 0; for (const m of ms) for (const a of m.addedNodes) if (a.classList && a.classList.contains('row') && a.classList.contains('ch')) n++; if (n) window.__rows.push([Math.round(performance.now() - window.__t0), n]); }).observe(document, { childList: true, subtree: true });
      const f = window.fetch; window.fetch = function (u) { if (String(u).includes('/api/epg')) window.__epg.push(Math.round(performance.now() - window.__t0)); return f.apply(this, arguments); }; })()` });
    await send('Page.reload');
    const t0 = Date.now();
    await sleep(SECONDS * 1000);
    const r = await ev(`({ rows: window.__rows, epg: window.__epg, now: Math.round(performance.now() - window.__t0) })`);
    const perSec = new Map(); for (const [t, n] of r.rows) { const s = Math.floor(t / 1000); perSec.set(s, (perSec.get(s) || { redraws: 0, rows: 0 })); perSec.get(s).redraws++; perSec.get(s).rows += n; }
    const epgSec = new Map(); for (const t of r.epg) epgSec.set(Math.floor(t / 1000), (epgSec.get(Math.floor(t / 1000)) || 0) + 1);
    console.log('second  list redraws  guide requests');
    for (let s = 0; s <= Math.floor(r.now / 1000); s++) console.log(String(s).padStart(6) + String((perSec.get(s) || { redraws: 0 }).redraws).padStart(14) + String(epgSec.get(s) || 0).padStart(16));
    const total = r.rows.length;
    console.log(`\ntotal list redraws in ${Math.round(r.now / 1000)} s: ${total}; guide requests: ${r.epg.length}`);
    const late = r.rows.filter(([t]) => t > 15000).length;
    console.log(`redraws after the first 15 seconds: ${late}`);
  } catch (e) { console.log('ERROR', e.message); }
  finally {
    try { ws && ws.close(); } catch {}
    try { execFileSync('taskkill', ['/PID', String(app.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
    mock.kill();
    await sleep(800);
    try { fs.rmSync(data, { recursive: true, force: true }); } catch {}
    process.exit(0);
  }
})();
