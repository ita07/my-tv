const B = process.env.BASE || 'http://127.0.0.1:8087';
let fails = 0, T = '';
// The server and this script read the clock separately, and the two can differ by a few milliseconds (seen on CI).
const near = (left, minutes) => left > (minutes - 1) * 60000 && left <= minutes * 60000 + 1000;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const j = async (p, o = {}) => { const r = await fetch(B + p, { ...o, headers: { 'x-token': T, 'content-type': 'application/json' }, body: o.json ? JSON.stringify(o.json) : undefined }); return { r, d: await r.json().catch(() => ({})) }; };
(async () => {
  T = (await (await fetch(B + '/api/boot')).json()).token;
  const src = (await j('/api/sources', { method: 'POST', json: { name: 'Counting', link: 'http://127.0.0.1:9193/get.php?username=u&password=p' } })).d.source.id;
  let a = await j('/api/share', { method: 'POST', json: { src, id: 100, title: 'Forever', max: 3, minutes: 0, via: 'local' } });
  const k = a.d.session.key;
  ok(a.r.ok && a.d.session.expires === null, 'minutes 0 = stays on until stopped (no expiry)');
  a = await j('/api/share', { method: 'POST', json: { src, id: 101, title: 'Default time', max: 3, via: 'local' } });
  const d = a.d.session.expires - Date.now();
  ok(near(d, 180), 'no duration given: defaults to 3 hours');
  a = await j('/api/share/update', { method: 'POST', json: { key: k, max: 7 } });
  ok(a.r.ok && a.d.session.max === 7 && a.d.session.expires === null, 'change the people limit without touching the time');
  a = await j('/api/share/update', { method: 'POST', json: { key: k, minutes: 60 } });
  const d2 = a.d.session.expires - Date.now();
  ok(a.r.ok && near(d2, 60) && a.d.session.max === 7, 'set an end time on a forever share');
  a = await j('/api/share/update', { method: 'POST', json: { key: k, minutes: 0 } });
  ok(a.d.session.expires === null, 'and switch it back to forever');
  a = await j('/api/share/update', { method: 'POST', json: { key: k, max: 9999 } });
  ok(a.d.session.max === 50, 'limit capped at 50 on update too');
  a = await j('/api/share/update', { method: 'POST', json: { key: 'a'.repeat(32), max: 2 } });
  ok(a.r.status === 404, 'updating an unknown share gives 404');
  const l = (await j('/api/share')).d.sessions.find((x) => x.key === k);
  ok(l && l.expires === null, 'listing reports forever as no expiry');
  a = await j('/api/share/stopall', { method: 'POST', json: {} });
  ok(a.r.ok && (await j('/api/share')).d.sessions.length === 0, 'stop all ends every share');
  // leave one running forever for the browser check of the tab
  await j('/api/share', { method: 'POST', json: { src, id: 100, title: 'Channel 1 News', max: 3, minutes: 0, via: 'local' } });
  await j('/api/share', { method: 'POST', json: { src, id: 102, title: 'Channel 3 Kids', max: 2, minutes: 60, via: 'custom', base: 'https://my-tv.example.com' } });
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED'); process.exit(fails ? 1 : 0);
})().catch((e) => { console.error('CRASH', e); process.exit(2); });
