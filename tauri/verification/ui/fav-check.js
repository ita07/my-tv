// Functional + speed check of favouriting in the Live view (1000 categories, 100k channels, logos).
// usage (repository root): node tauri/verification/ui/fav-check.js <path to my-tv-server.exe>
// Needs Microsoft Edge (headless, scratch profile). Drives the Live view and checks what favouriting does.
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const ROOT = path.resolve(__dirname, '../../..'); // the repository root
if (!process.argv[2]) { console.error('usage: node tauri/verification/ui/fav-check.js <path to my-tv-server.exe>'); process.exit(2); }
const SCR = __dirname;
const which = process.argv[2];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };

async function cdp(port) {
  let list; for (let i = 0; i < 60; i++) { try { list = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); if (list.find((t) => t.type === 'page')) break; } catch {} await sleep(250); }
  const t = list.find((x) => x.type === 'page');
  const ws = new WebSocket(t.webSocketDebuggerUrl); await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const waits = new Map();
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && waits.has(d.id)) { waits.get(d.id)(d); waits.delete(d.id); } };
  const send = (method, params = {}) => new Promise((res) => { const i = ++id; waits.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails.exception || r.result.exceptionDetails)); return r.result.result.value; };
  return { send, ev, close: () => ws.close() };
}
const favCount = `[...document.querySelectorAll('.cat')].find((c) => /Favorites/.test(c.textContent)).querySelector('.cat-count').textContent`;
const favOpt = `[...document.querySelectorAll('.cat-select option')].find((o) => /Favorites/.test(o.textContent)).textContent`;
const hearts = `[...document.querySelectorAll('.row.ch')].slice(0, 6).map((r) => r.querySelector('.row-fav').classList.contains('on') ? 1 : 0).join('')`;

(async () => {
  const mock = spawn('node', [path.join(SCR, 'mock-heavy.js')], { stdio: 'ignore' });
  const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'mytv-edge-'));
  const edge = spawn(EDGE, ['--headless=new', '--remote-debugging-port=9444', `--user-data-dir=${prof}`, '--no-first-run', '--window-size=1400,900', 'about:blank'], { stdio: 'ignore' });
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mytv-fav-'));
  const srv = spawn(which, [], { cwd: ROOT, env: { ...process.env, PORT: '8863', DATA_DIR: data, SHARE_PORT: '8963', CAST_PORT: '9063' }, stdio: 'ignore' });
  await sleep(2500);
  const c = await cdp(9444);
  try {
    const B = 'http://127.0.0.1:8863';
    const { token } = await (await fetch(B + '/api/boot')).json();
    await fetch(B + '/api/sources', { method: 'POST', headers: { 'x-token': token, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Heavy', link: 'http://127.0.0.1:9191/get.php?username=u&password=p' }) });
    await c.send('Page.navigate', { url: B + '/' });
    for (let i = 0; i < 120; i++) { await sleep(500); try { if (await c.ev(`document.querySelectorAll('.row.ch').length > 3`)) break; } catch {} }
    await sleep(1500);
    const click = (i) => c.ev(`(() => { const t0 = performance.now(); document.querySelectorAll('.row.ch .row-fav')[${i}].click(); return Math.round((performance.now() - t0) * 10) / 10; })()`);

    ok((await c.ev(favCount)) === '', 'Favorites count starts blank, page shows: ' + JSON.stringify(await c.ev(favCount)) + ' / ' + JSON.stringify(await c.ev(favOpt)) + ' / rows ' + await c.ev(`document.querySelectorAll('.row.ch').length`) + ' / cats ' + await c.ev(`document.querySelectorAll('.cat').length`));
    const t1 = await click(0); await sleep(150); const t2 = await click(2); await sleep(150); const t3 = await click(3);
    ok((await c.ev(favCount)) === '3', 'Favorites count shows 3 after three favourites: ' + await c.ev(favCount));
    ok((await c.ev(favOpt)) === 'Favorites (3)', 'the category dropdown says: ' + await c.ev(favOpt));
    ok((await c.ev(hearts)) === '101100', 'hearts on rows 1, 3 and 4 only: ' + await c.ev(hearts));
    console.log(`     time the page was blocked by each favourite click: ${t1} ms, ${t2} ms, ${t3} ms`);
    await click(0);
    ok((await c.ev(favCount)) === '2' && (await c.ev(hearts)) === '001100', 'unfavouriting row 1 gives count 2 and hearts ' + await c.ev(hearts));
    await sleep(900);
    const st = await (await fetch(B + '/api/state', { headers: { 'x-token': token } })).json();
    const saved = Object.values(st.fav || {})[0] || {};
    ok(JSON.stringify((saved.live || []).length) === '2', 'the two favourites were saved on the server: ' + JSON.stringify(saved.live));
    // the Favorites category: shows the two, unfavouriting removes the row, list stays correct
    await c.ev(`[...document.querySelectorAll('.cat-main')].find((b) => /Favorites/.test(b.textContent)).click()`); await sleep(400);
    ok((await c.ev(`document.querySelectorAll('.row.ch').length`)) === 2, 'Favorites category lists 2 channels');
    await click(0); await sleep(300);
    ok((await c.ev(`document.querySelectorAll('.row.ch').length`)) === 1 && (await c.ev(favCount)) === '1', 'unfavouriting inside Favorites removes the row (1 left, count ' + await c.ev(favCount) + ')');
    await click(0); await sleep(300);
    ok((await c.ev(`document.querySelectorAll('.row.ch').length`)) === 0 && (await c.ev(favCount)) === '', 'last one removed: empty list, count blank; message: ' + JSON.stringify(await c.ev(`document.querySelector('.empty.inline') && document.querySelector('.empty.inline').textContent`)));
    // keyboard: F on the cursor row in All channels
    await c.ev(`[...document.querySelectorAll('.cat-main')].find((b) => /All channels/.test(b.textContent)).click()`); await sleep(500);
    await c.ev(`(() => { const v = document.querySelector('.vlist'); v.focus(); v.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); v.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', bubbles: true })); })()`); await sleep(300);
    ok((await c.ev(favCount)) === '1' && /^1/.test(await c.ev(hearts)) || (await c.ev(favCount)) === '1', 'pressing F on a row favourites it (count ' + await c.ev(favCount) + ', hearts ' + await c.ev(hearts) + ')');
    const errs = await c.ev(`window.__errs || 'n/a'`);
  } catch (e) { console.log('ERROR', e.message); fails++; }
  finally { c.close(); srv.kill(); edge.kill(); mock.kill(); console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED'); process.exit(fails ? 1 : 0); }
})();
