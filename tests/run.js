'use strict';
// Runs the whole black-box test suite against a My TV server (any program that serves the My TV HTTP API).
//
//   node tests/run.js                              -> tests tauri\target\release\my-tv-server.exe (build it first)
//   node tests/run.js --cmd "path\to\my-tv-server.exe"   -> tests another build or location
//   node tests/run.js --only api,share             -> only some suites
//
// The server under test must read these environment variables:
//   PORT       HTTP port of the app                 DATA_DIR   folder for its data (fresh and empty for every suite)
//   CAST_PORT  (optional) DLNA cast listener port   SHARE_PORT (optional) share listener port
//   REMOTE_PORT  (optional) phone remote listener port
//   CLOUDFLARED  path used instead of the real cloudflared program (the suites point this at a stand-in)
// It must serve the My TV HTTP API. Nothing else is assumed about how it is written.
const { spawn, spawnSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');

const ROOT = path.join(__dirname, '..');
const MOCK = path.join(__dirname, 'mock');
const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : null; };
const CMD = opt('cmd') || `"${path.join(ROOT, 'tauri', 'target', 'release', process.platform === 'win32' ? 'my-tv-server.exe' : 'my-tv-server')}"`;
const only = (opt('only') || '').split(',').filter(Boolean);

const SUITES = [
  { name: 'api', file: 'api-test.js', port: 8081, mocks: ['mock.js'] },
  { name: 'cast', file: 'cast-test.js', port: 8084, mocks: ['mock.js', 'dlna-tv.js'] },
  { name: 'share', file: 'share-test.js', port: 8087, mocks: ['mock.js', 'mock3.js'], fakeTunnel: true },
  { name: 'forever', file: 'forever-test.js', port: 8087, mocks: ['mock.js', 'mock3.js'] },
  // env: more variables for this suite; seed: JSON files put in the data folder before the server starts
  { name: 'remote', file: 'remote-test.js', port: 8090, mocks: ['mock.js', 'dlna-tv.js'], env: { REMOTE_PORT: '8190' }, seed: { 'remote.json': { on: true, key: 'a'.repeat(32) } } },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const kill = (p) => { try { if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(p.pid), '/T', '/F'], { stdio: 'ignore' }); else p.kill('SIGKILL'); } catch { /* gone */ } };

async function waitUp(port, ms = 15000) {
  const t = Date.now();
  while (Date.now() - t < ms) { try { const r = await fetch(`http://127.0.0.1:${port}/api/boot`); if (r.ok) return true; } catch { /* not yet */ } await sleep(250); }
  return false;
}

async function runSuite(s) {
  const procs = [];
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mytv-test-'));
  try {
    for (const m of s.mocks) procs.push(spawn(process.execPath, [path.join(MOCK, m)], { stdio: 'ignore', windowsHide: true }));
    await sleep(700);
    const env = { ...process.env, PORT: String(s.port), DATA_DIR: data, ...s.env };
    for (const [name, content] of Object.entries(s.seed || {})) fs.writeFileSync(path.join(data, name), JSON.stringify(content));
    delete env.CLOUDFLARED; delete env.EXPECT_TUNNEL;
    if (s.fakeTunnel) { env.CLOUDFLARED = path.join(MOCK, 'fake-cloudflared.js'); env.EXPECT_TUNNEL = path.join(MOCK, 'fake-cloudflared.args.txt'); }
    const server = spawn(CMD, { cwd: ROOT, env, shell: true, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    procs.push(server);
    let log = ''; server.stdout.on('data', (d) => { log += d; }); server.stderr.on('data', (d) => { log += d; });
    if (!(await waitUp(s.port))) return { ok: false, out: `server did not start on port ${s.port}\n${log}` };
    const t = spawn(process.execPath, [path.join(__dirname, s.file)], { env: { ...env, BASE: `http://127.0.0.1:${s.port}` } });
    let out = ''; t.stdout.on('data', (d) => { out += d; }); t.stderr.on('data', (d) => { out += d; });
    const code = await new Promise((r) => t.on('close', r));
    return { ok: code === 0, out };
  } finally {
    procs.forEach(kill);
    await sleep(500);
    try { fs.rmSync(data, { recursive: true, force: true }); } catch { /* temp */ }
  }
}

(async () => {
  let bad = 0, checks = 0;
  for (const s of SUITES) {
    if (only.length && !only.includes(s.name)) continue;
    process.stdout.write(`\n=== ${s.name} (${s.file}) ===\n`);
    const r = await runSuite(s);
    const lines = r.out.split(/\r?\n/);
    const pass = lines.filter((l) => l.startsWith('PASS ')).length, fail = lines.filter((l) => l.startsWith('FAIL ') || l.startsWith('CRASH'));
    checks += pass;
    for (const l of fail) console.log(l);
    if (!r.ok && !fail.length) console.log(r.out.slice(-1500));
    console.log(r.ok ? `PASSED  ${pass} checks` : `FAILED  ${pass} passed, ${fail.length} failed`);
    if (!r.ok) bad++;
  }
  console.log(`\n${bad ? bad + ' suite(s) FAILED' : 'ALL SUITES PASSED'}  (${checks} checks)`);
  process.exit(bad ? 1 : 0);
})();
