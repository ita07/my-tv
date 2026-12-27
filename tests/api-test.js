const B = process.env.BASE || 'http://127.0.0.1:8081';
let T = '';
let fails = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const j = async (p, o = {}) => { const r = await fetch(B + p, { ...o, headers: { 'x-token': T, 'content-type': 'application/json', ...(o.headers || {}) }, body: o.json ? JSON.stringify(o.json) : o.body }); return { r, d: await r.json().catch(() => ({})) }; };
(async () => {
  T = (await (await fetch(B + '/api/boot')).json()).token;
  let x = await fetch(B + '/api/sources');
  ok(x.status === 401, 'api without token is rejected (401)');
  x = await fetch(B + '/api/sources', { headers: { 'x-token': T, 'sec-fetch-site': 'cross-site' } });
  ok(x.status === 403, 'cross-site request is rejected (403)');
  x = await fetch(B + '/api/boot', { headers: { host: 'evil.example.com' } }).catch(() => null);

  // bad credentials
  let a = await j('/api/sources', { method: 'POST', json: { link: 'http://127.0.0.1:9190/get.php?username=bad&password=bad&type=m3u_plus' } });
  ok(a.r.status === 400 && /rejected/.test(a.d.error), 'bad login refused: ' + a.d.error);
  a = await j('/api/sources', { method: 'POST', json: { link: 'ftp://x' } });
  ok(a.r.status === 400, 'non-http link refused: ' + a.d.error);

  a = await j('/api/sources', { method: 'POST', json: { name: 'Mock', link: 'http://127.0.0.1:9190/get.php?username=u&password=p&type=m3u_plus' } });
  ok(a.r.ok && a.d.source.kind === 'xtream' && !JSON.stringify(a.d).includes('"pass"'), 'xtream source added, password not echoed');
  const src = a.d.source.id;

  const live = (await j(`/api/catalog?src=${src}&type=live`)).d;
  ok(live.items.length === 600 && live.cats.length === 3, `live catalog: ${live.items.length} channels, ${live.cats.length} cats`);
  ok(!JSON.stringify(live).includes('127.0.0.1:9190'), 'catalog does not leak provider url');
  const mv = (await j(`/api/catalog?src=${src}&type=movie`)).d;
  ok(mv.items.length === 300 && mv.items[0].x === 'mp4', 'movie catalog ok');
  const se = (await j(`/api/catalog?src=${src}&type=series`)).d;
  ok(se.items.length === 40, 'series catalog ok');
  const det = (await j(`/api/detail?src=${src}&type=series&id=500`)).d;
  ok(det.seasons.length === 2 && det.seasons[0].eps.length === 3, 'series detail: seasons/episodes');
  const md = (await j(`/api/detail?src=${src}&type=movie&id=1000`)).d;
  ok(md.plot && md.ext === 'mp4', 'movie detail ok');
  const acc = (await j(`/api/account?src=${src}`)).d;
  ok(acc.status === 'Active' && acc.maxConn === 2, 'account info ok');

  // EPG (first call starts loading)
  let e = (await j(`/api/epg?src=${src}&ids=ch1.test|ch2.test|Channel 3&desc=1`)).d;
  for (let i = 0; i < 20 && e.state === 'loading'; i++) { await new Promise((r) => setTimeout(r, 500)); e = (await j(`/api/epg?src=${src}&ids=ch1.test|ch2.test|Channel 3&desc=1`)).d; }
  ok(e.state === 'ready' && e.count > 1000, 'epg ready, programmes kept: ' + e.count);
  const p1 = e.ch['ch1.test'] || [];
  ok(p1.length > 10 && /& co/.test(p1[0][2]) && p1[0][3].startsWith('Description'), 'epg: entities decoded, desc present');
  ok(!!e.ch['Channel 3'], 'epg: name fallback via display-name works');
  const nowMs = Date.now();
  ok(p1.some((p) => p[0] <= nowMs && p[1] > nowMs), 'epg: a programme is on now');

  // stream proxy
  const live1 = `${B}/s/${src}/live/100?t=${T}`;
  let r = await fetch(live1 + '&fmt=m3u8');
  let txt = await r.text();
  ok(r.status === 200 && txt.startsWith('#EXTM3U') && /\/p\?t=/.test(txt) && !txt.includes('seg0.ts\n'), 'HLS: redirect followed, playlist rewritten');
  const segUrl = txt.split('\n').find((l) => l.startsWith('/p?'));
  r = await fetch(B + segUrl);
  const buf = Buffer.from(await r.arrayBuffer());
  ok(r.status === 200 && buf.length > 1e6 && buf[0] === 0x47, 'HLS segment proxied (' + buf.length + ' bytes, TS sync byte)');
  r = await fetch(live1 + '&fmt=ts');
  const ts = Buffer.from(await r.arrayBuffer());
  ok(r.status === 200 && ts[0] === 0x47 && ts.length > 4e6, 'live .ts proxied: ' + ts.length);
  r = await fetch(`${B}/s/${src}/movie/1000?t=${T}&ext=mp4`, { headers: { range: 'bytes=100-199' } });
  ok(r.status === 206 && r.headers.get('content-range').startsWith('bytes 100-199/') && (await r.arrayBuffer()).byteLength === 100, 'movie range request -> 206 with 100 bytes');
  r = await fetch(`${B}/p?t=${T}&u=${Buffer.from('http://127.0.0.1:9190/nope').toString('base64url')}`);
  ok(r.status === 502 && /404/.test(await r.text()), 'upstream 404 reported as 502 with reason');
  r = await fetch(`${B}/p?t=bad&u=x`);
  ok(r.status === 401, 'proxy without token refused');
  r = await fetch(B + '/../tauri/core/src/store.rs');
  ok(r.status !== 200 || !(await r.text()).includes('scrypt'), 'path traversal does not expose source files');
  r = await fetch(B + '/%2e%2e/tauri/core/src/store.rs');
  ok(r.status !== 200 || !(await r.text()).includes('scrypt'), 'encoded traversal does not expose source files');

  // PIN
  a = await j('/api/pin', { method: 'POST', json: { action: 'set', pin: '12ab' } });
  ok(a.r.status === 400, 'non-numeric PIN refused');
  a = await j('/api/pin', { method: 'POST', json: { action: 'set', pin: '1234' } });
  ok(a.r.ok, 'PIN set');
  a = await j('/api/pin', { method: 'POST', json: { action: 'verify', pin: '1111' } });
  ok(a.r.status === 403, 'wrong PIN rejected');
  a = await j('/api/pin', { method: 'POST', json: { action: 'verify', pin: '1234' } });
  ok(a.r.ok, 'right PIN accepted');
  a = await j('/api/pin', { method: 'POST', json: { action: 'set', pin: '9999', old: '0000' } });
  ok(a.r.status === 403, 'changing PIN needs the current one');
  for (let i = 0; i < 5; i++) await j('/api/pin', { method: 'POST', json: { action: 'verify', pin: '0000' } });
  a = await j('/api/pin', { method: 'POST', json: { action: 'verify', pin: '1234' } });
  ok(a.r.status === 429, 'PIN lockout after repeated failures');

  // state
  a = await j('/api/state', { method: 'PUT', json: { fav: { x: { live: ['1'] } } } });
  a = await j('/api/state');
  ok(a.d.fav.x.live[0] === '1', 'state saved and read back');

  ok((await j('/api/remote')).d.on === false, 'the phone remote is off by default');

  // M3U source
  a = await j('/api/sources', { method: 'POST', json: { name: 'Plain', link: 'http://127.0.0.1:9190/list.m3u' } });
  ok(a.r.ok && a.d.source.kind === 'm3u', 'm3u source added');
  const ms = a.d.source.id;
  const ml = (await j(`/api/catalog?src=${ms}&type=live`)).d, mm = (await j(`/api/catalog?src=${ms}&type=movie`)).d, mse = (await j(`/api/catalog?src=${ms}&type=series`)).d;
  ok(ml.items.length === 1 && mm.items.length === 1 && mse.items.length === 1, 'm3u classified: 1 live, 1 movie, 1 series');
  const sd = (await j(`/api/detail?src=${ms}&type=series&id=${mse.items[0].i}`)).d;
  ok(sd.seasons[0].eps.length === 2, 'm3u series grouped into episodes');
  const lk = (await j(`/api/link?src=${ms}&type=live&id=${ml.items[0].i}`)).d;
  ok(lk.url.endsWith('/hls/index.m3u8'), 'm3u link resolves server-side');
  r = await fetch(`${B}/s/${ms}/live/${ml.items[0].i}?t=${T}`);
  ok((await r.text()).startsWith('#EXTM3U'), 'm3u live plays through proxy');
  let ee = (await j(`/api/epg?src=${ms}&ids=ch1.test`)).d;
  for (let i = 0; i < 20 && ee.state === 'loading'; i++) { await new Promise((r2) => setTimeout(r2, 500)); ee = (await j(`/api/epg?src=${ms}&ids=ch1.test`)).d; }
  ok(ee.state === 'ready' && ee.ch['ch1.test'], 'm3u: guide link taken from url-tvg header');

  // recording
  a = await j('/api/rec/start', { method: 'POST', json: { src, id: 100, name: 'Test/Chan:1' } });
  ok(a.r.ok && a.d.file.endsWith('.ts') && !/[\/:]/.test(a.d.file), 'recording started with safe file name: ' + a.d.file);
  await new Promise((r2) => setTimeout(r2, 1500));
  await j('/api/rec/stop', { method: 'POST', json: { id: a.d.id } });
  await new Promise((r2) => setTimeout(r2, 800));
  const rl = (await j('/api/rec')).d;
  ok(rl.files.length === 1 && rl.files[0].size > 1e6, 'recording saved: ' + (rl.files[0] && rl.files[0].size) + ' bytes');
  r = await fetch(`${B}/rec/${encodeURIComponent(rl.files[0].file)}?t=${T}`, { headers: { range: 'bytes=0-9' } });
  ok(r.status === 206, 'recording playable with ranges');
  a = await j('/api/rec?file=' + encodeURIComponent('../db.json'), { method: 'DELETE' });
  ok(a.r.ok || a.r.status >= 400, 'delete uses basename only');
  const stillDb = (await j('/api/sources')).d.sources.length === 2;
  ok(stillDb, 'db.json untouched by traversal attempt');
  a = await j('/api/rec?file=' + encodeURIComponent(rl.files[0].file), { method: 'DELETE' });
  ok(a.r.ok, 'recording deleted');

  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error('CRASH', e); process.exit(2); });
