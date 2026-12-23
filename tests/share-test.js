const B = process.env.BASE || 'http://127.0.0.1:8087';
let fails = 0, T = '';
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const j = async (p, o = {}) => { const r = await fetch(B + p, { ...o, headers: { 'x-token': T, 'content-type': 'application/json' }, body: o.json ? JSON.stringify(o.json) : undefined }); return { r, d: await r.json().catch(() => ({})) }; };
const prov = async () => (await fetch('http://127.0.0.1:9193/count')).json();
// open a live stream and collect bytes until closed
function viewer(url) {
  const v = { bytes: 0, chunks: [], status: 0, closed: false, ac: new AbortController() };
  v.done = fetch(url, { signal: v.ac.signal }).then(async (r) => {
    v.status = r.status;
    if (r.status !== 200) { await r.text(); return; }
    for await (const c of r.body) { v.bytes += c.length; if (v.bytes < 400000) v.chunks.push(Buffer.from(c)); }
  }).catch(() => {}).finally(() => { v.closed = true; });
  return v;
}
const waitFor = async (f, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await f()) return true; await sleep(100); } return false; };
const tsAligned = (buf) => { for (let o = 0; o < 188; o++) { let good = 0; for (let i = o; i + 188 < Math.min(buf.length, o + 188 * 20); i += 188) if (buf[i] === 0x47) good++; if (good >= 15) return true; } return false; };

(async () => {
  T = (await (await fetch(B + '/api/boot')).json()).token;
  let x = await fetch(B + '/api/share'); ok(x.status === 401, 'share API needs the app token');
  const src = (await j('/api/sources', { method: 'POST', json: { name: 'Counting', link: 'http://127.0.0.1:9193/get.php?username=u&password=p' } })).d.source.id;

  // validation
  let a = await j('/api/share', { method: 'POST', json: { src, via: 'local' } }); ok(a.r.status === 400, 'channel is required');
  a = await j('/api/share', { method: 'POST', json: { src, id: 100, via: 'custom', base: 'javascript:alert(1)' } }); ok(a.r.status === 400, 'custom address must be http(s)');
  a = await j('/api/share', { method: 'POST', json: { src, id: 100, via: 'custom', base: 'nonsense' } }); ok(a.r.status === 400, 'custom address must be a URL');
  ok((await j('/api/share')).d.sessions.length === 0, 'rejected requests created nothing');

  // ---- TS fan-out, limit 2
  a = await j('/api/share', { method: 'POST', json: { src, id: 100, title: 'Channel 1 <b>News</b>', max: 2, minutes: 60, via: 'local' } });
  const s = a.d.session;
  ok(a.r.ok && /^[a-f0-9]{32}$/.test(s.key) && s.mode === 'ts' && s.max === 2, 'share created: ts mode, 128-bit key, limit 2');
  ok(s.link === null && /\/v\/[a-f0-9]{32}$/.test(s.localLink), 'local-only share has no public link');
  const L = s.localLink;
  let pg = await fetch(L); const html = await pg.text();
  ok(pg.status === 200 && html.includes('&lt;b&gt;News') && !html.includes('<b>News') && html.includes(`/v/${s.key}/lib/mpegts.js`), 'viewer page served, title escaped');
  ok((await fetch(L + '/lib/mpegts.js')).status === 200 && (await fetch(L + '/lib/hls.js')).status === 200 && (await fetch(L + '/lib/other.js')).status === 404, 'player libraries served, nothing else');
  let st = await (await fetch(L + '/status')).json(); ok(st.viewers === 0 && st.max === 2 && st.mode === 'ts', 'status reports 0 watching');
  let c0 = await prov(); ok(c0.activeTs === 0, 'provider not touched until someone watches');

  const v1 = viewer(L + '/live.ts'); await sleep(500); const v2 = viewer(L + '/live.ts'); await sleep(700);
  const v3 = viewer(L + '/live.ts'); await sleep(700);
  ok(v1.status === 200 && v2.status === 200, 'viewers 1 and 2 are in');
  ok(v3.status === 503, 'viewer 3 is refused: stream is full');
  let c = await prov(); ok(c.activeTs === 1 && c.totalTs === 1, `ONE provider connection for 2 viewers (active ${c.activeTs}, opened ${c.totalTs})`);
  st = await (await fetch(L + '/status')).json(); ok(st.viewers === 2, 'status shows 2 watching');
  await sleep(1500);
  ok(v1.bytes > 500000 && v2.bytes > 400000, `both viewers receive data (${v1.bytes} / ${v2.bytes} bytes)`);
  ok(tsAligned(Buffer.concat(v1.chunks)) && tsAligned(Buffer.concat(v2.chunks)), 'both receive valid MPEG-TS');

  v1.ac.abort(); await sleep(400);
  const v4 = viewer(L + '/live.ts'); await sleep(600);
  ok(v4.status === 200, 'a freed slot can be taken by someone new');
  c = await prov(); ok(c.totalTs === 1, 'still only one provider connection ever opened');

  // same channel again reuses the session
  a = await j('/api/share', { method: 'POST', json: { src, id: 100, title: 'x', max: 5, via: 'local' } });
  ok(a.d.session.key === s.key && a.d.session.max === 5, 'sharing the same channel again reuses the session and updates the limit');
  await j('/api/share', { method: 'POST', json: { src, id: 100, title: 'x', max: 2, via: 'local' } });

  // everyone leaves -> provider connection is released
  v2.ac.abort(); v4.ac.abort();
  ok(await waitFor(async () => (await prov()).activeTs === 0, 20000), 'provider connection released after the last viewer leaves');
  const v5 = viewer(L + '/live.ts'); await sleep(900);
  c = await prov(); ok(v5.status === 200 && c.activeTs === 1 && c.totalTs === 2, 'a new viewer reopens it');

  // stop
  a = await j('/api/share/stop', { method: 'POST', json: { key: s.key } }); ok(a.d.ok === true, 'stop share');
  await sleep(500);
  ok(v5.closed, 'viewers are disconnected when the share stops');
  ok((await fetch(L)).status === 404 && (await fetch(L + '/status')).status === 404 && (await fetch(L + '/live.ts')).status === 404, 'link is dead after stopping');
  ok(await waitFor(async () => (await prov()).activeTs === 0, 3000), 'provider connection released on stop');

  // ---- security of the share listener
  const port = new URL(L).port, root = `http://127.0.0.1:${port}`;
  const neg = async (p) => (await fetch(root + p)).status;
  ok((await neg('/')) === 404 && (await neg('/api/boot')) === 404 && (await neg('/api/share')) === 404 && (await neg('/index.html')) === 404, 'listener serves nothing of the app');
  ok((await neg('/v/' + 'a'.repeat(32))) === 404 && (await neg('/v/abc')) === 404 && (await neg('/v/../api/boot')) === 404 && (await neg('/v/' + s.key + '/../../api/boot')) === 404, 'wrong keys and traversal get 404');
  ok((await fetch(root + '/v/' + 'a'.repeat(32), { method: 'POST' })).status === 405, 'POST not accepted');

  // ---- HLS mode (M3U source, .m3u8 channel)
  const src2 = (await j('/api/sources', { method: 'POST', json: { name: 'HLS list', link: 'http://127.0.0.1:9193/list.m3u' } })).d.source;
  const ch = (await j(`/api/catalog?src=${src2.id}&type=live`)).d.items[0];
  a = await j('/api/share', { method: 'POST', json: { src: src2.id, id: ch.i, title: 'HLS one', max: 2, via: 'local' } });
  const h = a.d.session; ok(a.r.ok && h.mode === 'hls', 'm3u8 channel shares in HLS mode');
  const H = h.localLink;
  ok((await fetch(H + '/index.m3u8')).status === 400, 'HLS without a viewer id is refused');
  const hits0 = (await (await fetch('http://127.0.0.1:9193/count')).json()).hits;
  const pl = await (await fetch(H + '/index.m3u8?v=viewer-aaaa')).text();
  ok(pl.startsWith('#EXTM3U') && !pl.includes('127.0.0.1:9193') && pl.includes(`/v/${h.key}/h?x=`) && pl.includes('v=viewer-aaaa'), 'playlist rewritten to the relay, provider address hidden');
  const segLine = pl.split('\n').find((l) => l.startsWith(`/v/${h.key}/h?x=`));
  const sr = await fetch(root + segLine); const sb = Buffer.from(await sr.arrayBuffer());
  ok(sr.status === 200 && sb[0] === 0x47, 'segment served through the relay');
  const sr2 = await fetch(root + segLine.replace('viewer-aaaa', 'viewer-bbbb')); await sr2.arrayBuffer();
  const hits1 = (await (await fetch('http://127.0.0.1:9193/count')).json()).hits;
  const segPath = Object.keys(hits1).find((k) => /seg\d+\.ts$/.test(k) && hits1[k] - (hits0[k] || 0) > 0);
  ok(sr2.status === 200 && segPath && hits1[segPath] - (hits0[segPath] || 0) === 1, 'two viewers, the segment was fetched from the provider ONCE');
  const sr3 = await fetch(root + segLine.replace('viewer-aaaa', 'viewer-cccc')); await sr3.arrayBuffer();
  ok(sr3.status === 503, 'third HLS viewer is refused: stream is full');
  ok((await (await fetch(H + '/status')).json()).viewers === 2, 'HLS status counts 2 watching');
  ok((await fetch(`${H}/h?x=${Buffer.from('file:///etc/passwd').toString('base64url')}&v=viewer-aaaa`)).status === 400, 'relay refuses non-http targets');
  await j('/api/share/stop', { method: 'POST', json: { key: h.key } });

  // ---- limits
  const keys = [];
  for (let i = 0; i < 4; i++) { a = await j('/api/share', { method: 'POST', json: { src, id: 100 + i, max: 1, via: 'local' } }); if (a.r.ok) keys.push(a.d.session.key); }
  a = await j('/api/share', { method: 'POST', json: { src, id: 110, max: 1, via: 'local' } });
  ok(keys.length === 4 && a.r.status === 400 && /up to 4/.test(a.d.error || ''), 'at most 4 channels shared at once');
  a = await j('/api/share', { method: 'POST', json: { src, id: 100, max: 9999, via: 'local' } });
  ok(a.d.session && a.d.session.max === 50, 'viewer limit capped at 50');
  for (const k of keys) await j('/api/share/stop', { method: 'POST', json: { key: k } });
  ok((await j('/api/share')).d.sessions.length === 0, 'all stopped');

  // ---- a provider that answers with garbage: nobody is shown its address, which holds the login
  const secret = (t) => /9190|\/live\/|u\/p|password/.test(t);
  const says = async (url) => (await fetch(url)).text();
  const mine = async (key) => ((await j('/api/share')).d.sessions.find((x) => x.key === key) || {}).error || '';
  const broken = (await j('/api/sources', { method: 'POST', json: { name: 'Broken', link: 'http://127.0.0.1:9190/get.php?username=u&password=p' } })).d.source.id;
  a = await j('/api/share', { method: 'POST', json: { src: broken, id: 695, title: 'Broken', max: 2, via: 'local' } });
  const dead = a.d.session;
  const v6 = viewer(dead.localLink + '/live.ts');
  await waitFor(async () => (await mine(dead.key)) !== '');
  let told = await says(dead.localLink + '/status');
  ok(!secret(told) && !JSON.parse(told).error, 'a guest is not told why the provider failed: ' + told);
  let why = await mine(dead.key);
  ok(why && !secret(why), 'the person sharing sees why, without the address: ' + why);
  v6.ac.abort();
  const played = await says(`${B}/s/${broken}/live/695?t=${T}&fmt=ts`);
  ok(played && !secret(played), 'playing it in the app says why, without the address: ' + played);
  await j('/api/share/stop', { method: 'POST', json: { key: dead.key } });

  // the same in HLS mode, where the guest's player is answered with the failure
  const list = (await j('/api/sources', { method: 'POST', json: { name: 'Broken HLS', link: 'http://127.0.0.1:9190/broken.m3u' } })).d.source;
  const one = (await j(`/api/catalog?src=${list.id}&type=live`)).d.items[0];
  a = await j('/api/share', { method: 'POST', json: { src: list.id, id: one.i, title: 'Broken HLS', max: 2, via: 'local' } });
  const answer = await fetch(a.d.session.localLink + '/index.m3u8?v=viewer-aaaa');
  told = (await answer.text()) + ' ' + (await says(a.d.session.localLink + '/status'));
  ok(answer.status === 502 && !secret(told) && !/error sending/.test(told), 'HLS: a guest is not told why either: ' + told);
  why = await mine(a.d.session.key);
  ok(why && !secret(why), 'HLS: the person sharing sees why, without the address: ' + why);
  await j('/api/share/stop', { method: 'POST', json: { key: a.d.session.key } });

  // ---- tunnel (fake cloudflared) / custom address
  a = await j('/api/share', { method: 'POST', json: { src, id: 100, max: 2, via: 'custom', base: 'https://my-tv.example.com/ignored/path' } });
  ok(a.d.session.link === `https://my-tv.example.com/v/${a.d.session.key}`, 'custom tunnel address builds the link');
  { const l = (await j('/api/share')).d.sessions.find((x) => x.key === a.d.session.key); ok(l && l.link === a.d.session.link && Number.isInteger(l.viewers), 'listing keeps the custom link and a numeric viewer count'); }
  await j('/api/share/stop', { method: 'POST', json: { key: a.d.session.key } });
  if (process.env.EXPECT_TUNNEL) {
    a = await j('/api/share', { method: 'POST', json: { src, id: 101, max: 2, via: 'cloudflare' } });
    ok(a.r.ok && a.d.tunnel.state === 'on' && a.d.session.link === `https://fake-words-example.trycloudflare.com/v/${a.d.session.key}`, 'tunnel started and public link built: ' + a.d.session.link);
    const args = require('fs').readFileSync(process.env.EXPECT_TUNNEL, 'utf8');
    ok(args.includes(`--url http://127.0.0.1:${port}`) && !args.includes('8787'), 'tunnel points at the share listener only, never the main app');
    a = await j('/api/share'); ok(a.d.sessions[0].link && a.d.tunnel.state === 'on', 'listing shows the link and tunnel state');
  } else {
    console.log('SKIP real-tunnel branch (cloudflared is installed here; run with EXPECT_TUNNEL and the stand-in program)');
  }
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED'); process.exit(fails ? 1 : 0);
})().catch((e) => { console.error('CRASH', e); process.exit(2); });

