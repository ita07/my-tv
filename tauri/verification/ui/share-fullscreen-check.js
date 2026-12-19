// Checks, in the real packaged app (WebView2), that the Share dialog works while the player is fullscreen:
// it must be visible inside the fullscreen player, opening it several times must give one dialog, and it must
// survive leaving fullscreen. Uses the mock provider (tests/mock/mock.js) and a scratch data folder.
//   node tauri/verification/ui/share-fullscreen-check.js <path to the portable exe>
// The app window appears on screen while this runs. Real mouse events are sent through the DevTools protocol.
const { spawn, execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const EXE = process.argv[2];
if (!EXE || !fs.existsSync(EXE)) { console.error('usage: node share-fullscreen-check.js <path to the portable exe>'); process.exit(2); }
const ROOT = path.resolve(__dirname, '../../..');
const SHOT = path.join(__dirname, '..', 'share-in-fullscreen.png');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PORT = 8874, CDP = 9334;
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };

(async () => {
  const mock = spawn('node', [path.join(ROOT, 'tests/mock/mock.js')], { stdio: 'ignore' });
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mytv-sharefs-'));
  const app = spawn(EXE, [], { env: { ...process.env, DATA_DIR: data, PORT: String(PORT), SHARE_PORT: String(PORT + 100), CAST_PORT: String(PORT + 200), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP}` }, stdio: 'ignore' });
  let ws;
  try {
    let B = `http://127.0.0.1:${PORT}`;
    for (let i = 0; i < 60; i++) { try { await fetch(B + '/api/boot'); break; } catch { await sleep(250); } }
    const { token } = await (await fetch(B + '/api/boot')).json();
    for (let i = 0; i < 60; i++) { try { await fetch('http://127.0.0.1:9190/list.m3u'); break; } catch { await sleep(250); } } // the mock provider is up
    const added = await fetch(B + '/api/sources', { method: 'POST', headers: { 'x-token': token, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Mock', link: 'http://127.0.0.1:9190/get.php?username=u&password=p' }) });
    ok(added.ok, 'the mock provider was added (HTTP ' + added.status + ')');

    let list; for (let i = 0; i < 60; i++) { try { list = await (await fetch(`http://127.0.0.1:${CDP}/json`)).json(); if (list.find((t) => t.type === 'page')) break; } catch {} await sleep(250); }
    ws = new WebSocket(list.find((t) => t.type === 'page').webSocketDebuggerUrl); await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
    let id = 0; const waits = new Map();
    ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && waits.has(d.id)) { waits.get(d.id)(d); waits.delete(d.id); } };
    const send = (method, params = {}) => new Promise((res) => { const i = ++id; waits.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
    const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails.exception || r.result.exceptionDetails)); return r.result.result.value; };
    const centre = (sel) => ev(`(() => { const e = ${sel}; if (!e) return null; const b = e.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`);
    // a real mouse click on an element (moves first, so the player wakes up and shows its buttons)
    const click = async (sel) => {
      let p = await centre(sel); if (!p) throw new Error('not found: ' + sel);
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y }); await sleep(150);
      p = await centre(sel);
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 });
      await sleep(120);
    };
    const btn = (label) => `document.querySelector('.player button[aria-label="${label}"]')`;
    const dialogs = () => ev(`document.querySelectorAll('.backdrop').length`);
    const settle = async (n) => { for (let i = 0; i < 20; i++) { if ((await dialogs()) === n) return; await sleep(150); } }; // wait for n dialogs

    await send('Page.reload');
    for (let i = 0; i < 60; i++) { await sleep(500); if (await ev(`document.querySelectorAll('.row.ch').length > 2`)) break; }
    await click(`document.querySelector('.row.ch')`);
    for (let i = 0; i < 40; i++) { await sleep(250); if (await ev(`!!document.querySelector('.player video') && document.querySelector('.player video').readyState >= 2`)) break; }
    ok(await ev(`!!document.querySelector('.player video') && document.querySelector('.player video').readyState >= 2`), 'a live channel is playing');

    // --- not fullscreen: one click, one dialog
    await click(btn('Share with people')); await settle(1);
    ok((await dialogs()) === 1, 'normal window: one click opens one share dialog (' + await dialogs() + ')');
    await click(`document.querySelector('.backdrop .modal-actions button')`); await settle(0);   // Cancel
    ok((await dialogs()) === 0, 'Cancel closes it');

    // --- fullscreen
    await click(btn('Fullscreen')); await sleep(900);
    ok(await ev(`!!document.fullscreenElement`), 'the player is fullscreen');
    const skip = await ev(`({ hidden: document.querySelectorAll('[data-fs-skip]').length, playerHidden: !!document.fullscreenElement.closest('[data-fs-skip]'), listHidden: !!document.querySelector('.list-pane[data-fs-skip]') && !!document.querySelector('.cats-pane[data-fs-skip]') })`);
    ok(skip.hidden > 0 && !skip.playerHidden && skip.listHidden, 'in fullscreen the channel list and categories are not drawn, the player is: ' + JSON.stringify(skip));
    await click(btn('Share with people'));   // one real click: the dialog must be there to see
    await settle(1);
    const inFs = await ev(`(() => { const b = document.querySelectorAll('.backdrop'); const m = document.querySelector('.backdrop .modal'); if (!m) return { n: b.length }; const r = m.getBoundingClientRect(); const top = document.elementFromPoint(r.x + r.width / 2, r.y + 30); return { n: b.length, parentIsFullscreen: b[0].parentNode === document.fullscreenElement, onScreen: r.width > 100 && r.x >= 0 && r.y >= 0 && r.right <= innerWidth && r.bottom <= innerHeight, topmostIsDialog: !!top && !!top.closest('.modal') }; })()`);
    console.log('     fullscreen, one click on Share ->', JSON.stringify(inFs));
    ok(inFs.n === 1, 'fullscreen: one click gives one dialog');
    ok(inFs.parentIsFullscreen && inFs.onScreen && inFs.topmostIsDialog, 'the dialog is inside the fullscreen player and on top, where you can see it');
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(SHOT, Buffer.from(shot.result.data, 'base64'));
    // a notice shown while fullscreen must be visible too
    await ev(`import('/js/ui.js').then((u) => u.toast('Visible in fullscreen'))`); await sleep(200);
    ok(await ev(`document.querySelector('#toasts').parentNode === document.fullscreenElement`), 'a notice (toast) shown in fullscreen is inside the fullscreen player');

    // extra clicks on Share while the dialog is open (the button is under the dimmed backdrop, so use script clicks)
    await ev(`(() => { const b = ${btn('Share with people')}; b.click(); b.click(); b.click(); })()`); await sleep(900);
    ok((await dialogs()) === 1, 'three more clicks on Share while it is open still leave one dialog (' + await dialogs() + ')');
    // a real click on the dimmed area outside the dialog closes it, then Share can be opened again (fullscreen)
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 6, y: 6, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 6, y: 6, button: 'left', clickCount: 1 }); await settle(0);
    ok((await dialogs()) === 0, 'a click outside the dialog closes it');
    // four clicks in the same instant (before the first dialog has even appeared): still one dialog
    await ev(`(() => { const b = ${btn('Share with people')}; b.click(); b.click(); b.click(); b.click(); })()`); await settle(1); await sleep(700);
    ok((await dialogs()) === 1, 'four instant clicks give one dialog (' + await dialogs() + ')');

    // --- leave fullscreen with the dialog open
    await ev(`document.exitFullscreen()`); await sleep(900);
    ok(!(await ev(`!!document.fullscreenElement`)), 'left fullscreen');
    ok((await ev(`document.querySelectorAll('[data-fs-skip]').length`)) === 0, 'after leaving fullscreen everything is drawn again');
    const after = await ev(`({ n: document.querySelectorAll('.backdrop').length, inBody: document.querySelector('.backdrop').parentNode === document.body, toastInBody: document.querySelector('#toasts').parentNode === document.body })`);
    ok(after.n === 1 && after.inBody && after.toastInBody, 'after leaving fullscreen there is still exactly one dialog, moved back to the page: ' + JSON.stringify(after));
    await click(`document.querySelector('.backdrop .modal-actions button')`); await settle(0);
    ok((await dialogs()) === 0, 'Cancel closes it');
    await click(btn('Share with people')); await settle(1);
    ok((await dialogs()) === 1, 'after closing, Share opens a dialog again');
    await click(`document.querySelector('.backdrop .modal-actions button')`);
  } catch (e) { console.log('ERROR', e.message); fails++; }
  finally {
    try { ws && ws.close(); } catch {}
    try { execFileSync('taskkill', ['/PID', String(app.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
    mock.kill();
    await sleep(800);
    try { fs.rmSync(data, { recursive: true, force: true }); } catch {}
    console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
    process.exit(fails ? 1 : 0);
  }
})();
