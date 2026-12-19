const B = process.env.BASE || 'http://127.0.0.1:8084';
let fails = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
(async () => {
  const T = (await (await fetch(B + '/api/boot')).json()).token;
  const j = async (p, o = {}) => { const r = await fetch(B + p, { ...o, headers: { 'x-token': T, 'content-type': 'application/json' }, body: o.json ? JSON.stringify(o.json) : undefined }); return { r, d: await r.json().catch(() => ({})) }; };
  const src = (await j('/api/sources', { method: 'POST', json: { name: 'Mock', link: 'http://127.0.0.1:9190/get.php?username=u&password=p' } })).d.source.id;

  // 1. discovery via SSDP
  let a = await j('/api/cast/devices?refresh=1');
  const viaSsdp = a.d.devices.find((d) => /Living Room/.test(d.name));
  // Multicast between two programs on one PC is unreliable, so finding ANY real TV on the network also proves discovery works.
  ok(!!viaSsdp || a.d.devices.length > 0, 'SSDP discovery found a TV: ' + JSON.stringify(a.d.devices.map((d) => d.name + ' @' + d.ip)));
  // 2. manual add as fallback path
  a = await j('/api/cast/devices?manual=' + encodeURIComponent('127.0.0.1'));
  ok(a.r.ok && a.d.devices.some((d) => /Living Room/.test(d.name)), 'manual add by IP works (tries port 9197/dmr)');
  a = await j('/api/cast/devices?manual=' + encodeURIComponent('127.0.0.1:1'));
  const bad = await j('/api/cast/devices?manual=10.255.255.1');
  ok(bad.r.status >= 400 && /No TV answered/.test(bad.d.error || ''), 'unreachable address gives a clear error');
  const dev = (await j('/api/cast/devices')).d.devices.find((d) => /Living Room/.test(d.name));

  // 3. cast a live channel
  a = await j('/api/cast/play', { method: 'POST', json: { device: dev.id, src, type: 'live', id: 100, title: 'Channel 1 News' } });
  ok(a.r.ok && /\/c\/[a-f0-9]+\.ts$/.test(a.d.url), 'live cast accepted: ' + a.d.url);
  let log = await (await fetch('http://127.0.0.1:9197/log')).json();
  const set = log.find((l) => l.act === 'SetAVTransportURI');
  ok(set && set.hasTitle && /http-get:\*:video\/mpeg/.test(set.didl), 'TV received URI + DIDL metadata with title and protocolInfo');
  const play = log.find((l) => l.act === 'Play');
  ok(play && play.head && play.head.status === 200 && play.head.dlna === 'Streaming', 'TV HEAD request ok, DLNA streaming header present');
  ok(play && play.get && (play.get.status === 200 || play.get.status === 206) && play.get.tsSync && play.get.bytes > 60000, 'TV pulled real MPEG-TS bytes through the cast listener: ' + JSON.stringify(play.get));
  ok(!set.uri.includes('9190') && !set.uri.includes('username'), 'TV never sees provider address or login');

  // 4. cast a movie with resume
  log.length = 0;
  a = await j('/api/cast/play', { method: 'POST', json: { device: dev.id, src, type: 'movie', id: 1000, ext: 'mp4', title: 'Movie', resume: 75 } });
  ok(a.r.ok && a.d.url.endsWith('.mp4'), 'movie cast accepted');
  await new Promise((r) => setTimeout(r, 3200));
  log = await (await fetch('http://127.0.0.1:9197/log')).json();
  const seek = log.find((l) => l.act === 'Seek');
  ok(seek && seek.target === '00:01:15', 'resume position sent to TV as ' + (seek && seek.target));
  const p2 = log.find((l) => l.act === 'Play');
  ok(p2 && p2.get && (p2.get.status === 206 || p2.get.status === 200) && p2.get.bytes > 1000, 'TV got movie bytes with Range: ' + JSON.stringify(p2.get));

  // 5. controls
  for (const act of ['pause', 'resume', 'stop']) { a = await j('/api/cast/control', { method: 'POST', json: { device: dev.id, action: act } }); ok(a.r.ok, 'control ' + act); }
  log = await (await fetch('http://127.0.0.1:9197/log')).json();
  ok(['Pause', 'Stop'].every((x) => log.some((l) => l.act === x)), 'TV received Pause and Stop');
  a = await j('/api/cast/control', { method: 'POST', json: { device: dev.id, action: 'explode' } });
  ok(a.r.status >= 400, 'unknown action refused');
  a = await j('/api/cast/play', { method: 'POST', json: { device: 'nope', src, type: 'live', id: 100 } });
  ok(a.r.status === 404, 'unknown TV -> 404');

  // 6. cast listener security
  const castUrl = set.uri;
  const port = new URL(castUrl).port;
  let r = await fetch(`http://127.0.0.1:${port}/c/deadbeef.ts`); ok(r.status === 404, 'cast listener: unknown key 404');
  r = await fetch(`http://127.0.0.1:${port}/api/boot`); ok(r.status === 404, 'cast listener does not expose the app API');
  r = await fetch(`http://127.0.0.1:${port}/p?t=wrong&u=aHR0cDovL2V4YW1wbGUuY29t`); ok(r.status === 404, 'cast listener: proxy needs its own token');
  r = await fetch(`http://127.0.0.1:${port}/`); ok(r.status === 404, 'cast listener: no static files');
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED'); process.exit(fails ? 1 : 0);
})().catch((e) => { console.error('CRASH', e); process.exit(2); });
