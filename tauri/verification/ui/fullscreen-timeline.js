// Measures what happens, and when, after the Fullscreen button of the player is pressed in the packaged app:
// the size of the app window (from Windows) and of the page / player (from the page), on one clock.
//   node tauri/verification/ui/fullscreen-timeline.js <path to the portable exe>
// The app window appears on screen while this runs. A real mouse click is sent through the DevTools protocol.
const { spawn, execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const EXE = process.argv[2];
if (!EXE || !fs.existsSync(EXE)) { console.error('usage: node fullscreen-timeline.js <path to the portable exe>'); process.exit(2); }
const ROOT = path.resolve(__dirname, '../../..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PORT = 8876, CDP = 9336;
// HEAVY=1 uses the big mock provider (100,000 channels, 1,000 categories, a 10,000-channel guide) instead of the small one
const HEAVY = !!process.env.HEAVY, MOCK_PORT = HEAVY ? 9191 : 9190;

(async () => {
  const mock = spawn('node', [HEAVY ? path.join(__dirname, 'mock-heavy.js') : path.join(ROOT, 'tests/mock/mock.js')], { stdio: 'ignore' });
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mytv-fstl-'));
  const app = spawn(EXE, [], { env: { ...process.env, DATA_DIR: data, PORT: String(PORT), SHARE_PORT: String(PORT + 100), CAST_PORT: String(PORT + 200), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP}` }, stdio: 'ignore' });
  let ws, sampler;
  try {
    const B = `http://127.0.0.1:${PORT}`;
    for (let i = 0; i < 60; i++) { try { await fetch(B + '/api/boot'); break; } catch { await sleep(250); } }
    const { token } = await (await fetch(B + '/api/boot')).json();
    for (let i = 0; i < 60; i++) { try { await fetch(`http://127.0.0.1:${MOCK_PORT}/list.m3u`); break; } catch { await sleep(250); } }
    await fetch(B + '/api/sources', { method: 'POST', headers: { 'x-token': token, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Mock', link: `http://127.0.0.1:${MOCK_PORT}/get.php?username=u&password=p` }) });
    let list; for (let i = 0; i < 60; i++) { try { list = await (await fetch(`http://127.0.0.1:${CDP}/json`)).json(); if (list.find((t) => t.type === 'page')) break; } catch {} await sleep(250); }
    ws = new WebSocket(list.find((t) => t.type === 'page').webSocketDebuggerUrl); await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
    let id = 0; const waits = new Map();
    ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && waits.has(d.id)) { waits.get(d.id)(d); waits.delete(d.id); } };
    const send = (method, params = {}) => new Promise((res) => { const i = ++id; waits.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
    const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails.exception || r.result.exceptionDetails)); return r.result.result.value; };
    const centre = (sel) => ev(`(() => { const e = ${sel}; if (!e) return null; const b = e.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`);
    const click = async (sel) => {
      let p = await centre(sel); if (!p) throw new Error('not found: ' + sel);
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y }); await sleep(150);
      p = await centre(sel);
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 });
    };
    if (process.env.FORMAT) { const st = await (await fetch(B + '/api/state', { headers: { 'x-token': token } })).json(); st.prefs = { ...(st.prefs || {}), liveFormat: process.env.FORMAT }; await fetch(B + '/api/state', { method: 'PUT', headers: { 'x-token': token, 'content-type': 'application/json' }, body: JSON.stringify(st) }); console.log('live stream format:', process.env.FORMAT); }
    await send('Page.reload');
    for (let i = 0; i < 60; i++) { await sleep(500); if (await ev(`document.querySelectorAll('.row.ch').length > 2`)) break; }
    await click(`document.querySelector('.row.ch')`);
    for (let i = 0; i < 40; i++) { await sleep(250); if (await ev(`!!document.querySelector('.player video') && document.querySelector('.player video').readyState >= 2`)) break; }
    await sleep(1500);

    await send('Performance.enable');
    const metrics = async () => Object.fromEntries((await send('Performance.getMetrics')).result.metrics.map((m) => [m.name, m.value]));
    const press = async (what, act) => {
      // page-side log: every animation frame where something about the size changed
      await ev(`(() => { window.__log = []; const t0 = performance.timeOrigin; let last = ''; const p = document.querySelector('.player');
        const tick = () => { const b = p.getBoundingClientRect(); const s = 'page ' + innerWidth + 'x' + innerHeight + ', player ' + Math.round(b.width) + 'x' + Math.round(b.height) + ', fullscreenElement=' + (document.fullscreenElement ? 'player' : 'none');
          if (s !== last) { last = s; window.__log.push([Math.round(t0 + performance.now()), s]); } if (!window.__stop) requestAnimationFrame(tick); };
        window.__stop = false; document.addEventListener('fullscreenchange', () => window.__log.push([Math.round(t0 + performance.now()), 'event: fullscreenchange']));
        tick(); })()`);
      sampler = spawn('powershell', ['-NoProfile', '-File', path.join(__dirname, 'window-sampler.ps1'), '-ProcessId', String(app.pid), '-Seconds', '4.5'], { stdio: ['ignore', 'pipe', 'ignore'] });
      let winLog = ''; sampler.stdout.on('data', (d) => (winLog += d));
      const sampled = new Promise((r) => sampler.on('close', r));
      for (let i = 0; i < 40 && !winLog; i++) await sleep(100); // the sampler is running once it has printed the first state
      await sleep(400);
      const p = await centre(`document.querySelector('.player button[aria-label="Fullscreen"]')`);
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y }); await sleep(200);
      const q = await centre(`document.querySelector('.player button[aria-label="Fullscreen"]')`);
      const m0 = await metrics();
      const t0 = Date.now();
      if (act) await act(); else {
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: q.x, y: q.y, button: 'left', clickCount: 1 });
        await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: q.x, y: q.y, button: 'left', clickCount: 1 });
      }
      await sleep(2200);
      const m1 = await metrics();
      const d = (k) => Math.round(((m1[k] || 0) - (m0[k] || 0)) * 1000);
      const pageLog = await ev(`(window.__stop = true, window.__log)`);
      await sampled;
      const rows = [[t0, act ? '>>> leaving fullscreen (document.exitFullscreen)' : '>>> mouse click on the Fullscreen button']];
      for (const [t, s] of pageLog) rows.push([t, s]);
      for (const line of winLog.split(/\r?\n/).filter(Boolean)) { const [t, s] = line.split('|'); rows.push([+t, s]); }
      rows.sort((a, b) => a[0] - b[0]);
      console.log(`\n--- ${what} (ms after the click) ---`);
      for (const [t, s] of rows) if (t >= t0 - 50) console.log(String(t - t0).padStart(6) + '  ' + s);
      console.log(`  browser work during the press: layout ${d('LayoutDuration')} ms (${Math.round(m1.LayoutCount - m0.LayoutCount)}x), style recalculation ${d('RecalcStyleDuration')} ms (${Math.round(m1.RecalcStyleCount - m0.RecalcStyleCount)}x), scripts ${d('ScriptDuration')} ms, all tasks ${d('TaskDuration')} ms`);
      return rows.filter(([t]) => t >= t0 - 50);
    };
    await press('ENTER fullscreen');
    await ev(`document.exitFullscreen()`); await sleep(1500);
    await press('ENTER fullscreen, second time');
    await press('LEAVE fullscreen', () => ev('document.exitFullscreen()'));
  } catch (e) { console.log('ERROR', e.message); }
  finally {
    try { ws && ws.close(); } catch {}
    try { sampler && sampler.kill(); } catch {}
    try { execFileSync('taskkill', ['/PID', String(app.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
    mock.kill();
    await sleep(800);
    try { fs.rmSync(data, { recursive: true, force: true }); } catch {}
    process.exit(0);
  }
})();
