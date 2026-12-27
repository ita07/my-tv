// Mock Xtream-style provider for testing My TV locally. Not part of the app.
const http = require('http'), fs = require('fs'), path = require('path');
const D = __dirname;
const now = Math.floor(Date.now() / 1000);
const fmt = (t) => { const d = new Date(t * 1000); const p = (n) => String(n).padStart(2, '0'); return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}00 +0000`; };
const cats = [{ category_id: '1', category_name: 'News' }, { category_id: '2', category_name: 'Sports' }, { category_id: '3', category_name: 'Adult (locked test)' }];
const live = Array.from({ length: 600 }, (_, i) => ({ stream_id: 100 + i, name: `Channel ${i + 1} ${['News', 'Sport', 'Kids'][i % 3]}`, category_id: String((i % 3) + 1), stream_icon: ['http://logos.example/1.png', 'http://logos.example/u/p/2.png'][i] || '', epg_channel_id: i < 400 ? `ch${i + 1}.test` : '', added: String(now - i * 1000) }));
const vod = Array.from({ length: 300 }, (_, i) => ({ stream_id: 1000 + i, name: `Movie ${String.fromCharCode(65 + (i % 26))}${i} (${1990 + (i % 35)})`, category_id: String((i % 2) + 1), stream_icon: '', rating_5based: ((i % 10) / 2).toFixed(1), added: String(now - i * 5000), container_extension: 'mp4' }));
const series = Array.from({ length: 40 }, (_, i) => ({ series_id: 500 + i, name: `Series ${i + 1}`, category_id: '1', cover: '', rating_5based: '4.0', last_modified: String(now - i * 9000), releaseDate: `${2000 + i}-01-01` }));
const progs = (id) => { const out = []; let t = Math.floor(now / 1800) * 1800 - 4 * 3600; for (let k = 0; k < 120; k++) { out.push(`<programme start="${fmt(t)}" stop="${fmt(t + 1800)}" channel="ch${id}.test"><title>Show ${k} on ${id} &amp; co</title><desc>Description of show ${k}.</desc></programme>`); t += 1800; } return out.join('\n'); };
const send = (res, code, body, type = 'application/json') => { res.writeHead(code, { 'content-type': type }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
function file(req, res, p, type) {
  const st = fs.statSync(p); const r = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  let s = 0, e = st.size - 1, code = 200; const h = { 'content-type': type, 'accept-ranges': 'bytes' };
  if (r) { s = +r[1] || 0; if (r[2]) e = +r[2]; code = 206; h['content-range'] = `bytes ${s}-${e}/${st.size}`; }
  h['content-length'] = e - s + 1; res.writeHead(code, h); fs.createReadStream(p, { start: s, end: e }).pipe(res);
}
// Channels 690-694 go wrong the way a provider's long connection does (for the cast tests). Every packet carries
// the number of the connection, so a test can see that a later connection took over.
const flaky = { seen: {}, open: {} };
let once = 0;
function flakyLive(res, id) {
  const n = (flaky.seen[id] = (flaky.seen[id] || 0) + 1);
  if (id === 693 && n > 1) return send(res, 500, { error: 'busy' });
  const packet = Buffer.alloc(188, 0xff); packet.set([0x47, 0x1f, 0xff, 0x10, n]);
  const block = Buffer.concat(Array(20).fill(packet));
  flaky.open[id] = (flaky.open[id] || 0) + 1;
  res.writeHead(200, { 'content-type': 'video/mp2t' });
  res.write(block);
  let feed, drop;
  if (id === 694) feed = setInterval(() => res.write(block), 100); // never goes wrong
  else {
    res.write(packet.subarray(0, 50)); // stops in the middle of a packet
    drop = setTimeout(() => {
      if (id === 691) res.socket.resetAndDestroy(); // broken
      else if (id !== 692) res.end(); // closed; 692 goes silent and stays open
    }, 300);
  }
  res.on('close', () => { flaky.open[id]--; clearInterval(feed); clearTimeout(drop); });
}
// Movies 7001-7009 are files that go wrong part way. Every 4 bytes spell their own position, so a test can see that
// nothing is missing, repeated or out of place after a reconnect.
const BIG = Buffer.alloc(3 * 1024 * 1024); for (let i = 0; i < BIG.length; i += 4) BIG.writeUInt32BE(i, i);
function flakyFile(req, res, id) {
  const n = (flaky.seen[id] = (flaky.seen[id] || 0) + 1);
  if (id === 7004 && n > 1) return send(res, 500, { error: 'busy' });
  const r = id === 7005 && n > 1 ? null : /bytes=(\d+)-(\d*)/.exec(req.headers.range || ''); // 7005 forgets how to resume
  const from = r ? +r[1] : 0, to = r && r[2] ? +r[2] : BIG.length - 1;
  res.writeHead(r ? 206 : 200, { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': to - from + 1, ...(r ? { 'content-range': `bytes ${from}-${to}/${BIG.length}` } : {}) });
  flaky.open[id] = (flaky.open[id] || 0) + 1;
  let feed;
  res.on('close', () => { flaky.open[id]--; clearInterval(feed); });
  const part = BIG.subarray(from, to + 1);
  // How much comes before it goes wrong: always for 7001 and 7006, once for the others, never for 7009.
  const often = id === 7001 || id === 7006;
  const cut = id === 7009 ? 0 : often ? 700 * 1024 : n === 1 ? 1024 * 1024 : 0;
  if (id === 7007) { // slow
    let at = 0;
    feed = setInterval(() => { res.write(part.subarray(at, at + 16384)); at += 16384; if (at >= part.length) { clearInterval(feed); res.end(); } }, 100);
    return;
  }
  if (!cut || part.length <= cut) return res.end(part);
  res.write(part.subarray(0, cut), () => setTimeout(() => {
    if (id === 7002) res.socket.resetAndDestroy(); // broken
    else if (id !== 7003) res.socket.end(); // closed; 7003 goes silent and stays open
  }, 100));
}
http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x'); const p = u.pathname; const a = u.searchParams.get('action');
  if (p === '/player_api.php') {
    // the account "lo" has live channels only: for series it answers with something that is not a list
    const liveOnly = u.searchParams.get('username') === 'lo';
    if ((u.searchParams.get('username') !== 'u' && !liveOnly) || u.searchParams.get('password') !== 'p') return send(res, 200, { user_info: { auth: 0 } });
    if (liveOnly && a === 'get_series') return send(res, 200, {});
    if (!a) return send(res, 200, { user_info: { auth: 1, status: 'Active', exp_date: String(now + 86400 * 90), max_connections: '2', active_cons: '0' }, server_info: { url: 'localhost' } });
    if (a === 'get_live_categories' || a === 'get_vod_categories' || a === 'get_series_categories') return send(res, 200, cats);
    if (a === 'get_live_streams') return send(res, 200, live);
    if (a === 'get_vod_streams') return send(res, 200, vod);
    if (a === 'get_series') return send(res, 200, series);
    if (a === 'get_vod_info') return send(res, 200, { info: { plot: 'A mock movie plot.', genre: 'Drama', duration: '00:00:20', rating_5based: 4, releasedate: '2001-05-05', cast: 'A, B' }, movie_data: { container_extension: 'mp4' } });
    if (a === 'get_series_info') return send(res, 200, { info: { plot: 'A mock series.', genre: 'Comedy' }, episodes: { 1: [1, 2, 3].map((n) => ({ id: 9000 + n, episode_num: n, title: `Pilot ${n}`, container_extension: 'mp4', info: { duration: '00:00:20', plot: 'Episode plot ' + n } })), 2: [1, 2].map((n) => ({ id: 9190 + n, episode_num: n, title: `Second ${n}`, container_extension: 'mp4', info: {} })) } });
    if (a === 'get_short_epg') return send(res, 200, { epg_listings: [] });
  }
  if (p === '/xmltv.php') { let ch = ''; for (let i = 1; i <= 400; i += 1) ch += `<channel id="ch${i}.test"><display-name>Channel ${i}</display-name></channel>`; return send(res, 200, `<?xml version="1.0"?><tv>${ch}${Array.from({ length: 400 }, (_, i) => progs(i + 1)).join('\n')}</tv>`, 'application/xml'); }
  let m;
  // Channel 695 answers with something that is not HTTP, as a broken provider or a box in between can.
  if (/^\/live\/u\/p\/695\.(ts|m3u8)$/.test(p)) return res.socket.end('NOT-HTTP\r\n\r\n');
  if (p === '/broken.m3u') return send(res, 200, '#EXTM3U\n#EXTINF:-1 group-title="News",Broken One\nhttp://127.0.0.1:9190/live/u/p/695.m3u8\n', 'audio/x-mpegurl');
  if (p === '/accents.m3u') return send(res, 200, '#EXTM3U\n#EXTINF:-1 group-title="News",Ελλάδα TV\nhttp://127.0.0.1:9190/hls/index.m3u8\n#EXTINF:-1 tvg-logo="http://user:secret@logos.example/c.png" group-title="News",Café Uno\nhttp://127.0.0.1:9190/hls/index.m3u8\n', 'audio/x-mpegurl');
  // a list with the login in the path of its own address and of its streams, and in some of its logos
  if (p === '/SomeUser/Secret99/list.m3u') {
    const entry = (name, logo, stream) => `#EXTINF:-1 tvg-logo="${logo}",${name}\nhttp://127.0.0.1:9190${stream}\n`;
    return send(res, 200, '#EXTM3U\n' + entry('Login One', 'http://h.example/logo/SomeUser/Secret99/a.png', '/live/SomeUser/Secret99/100.ts')
      + entry('Login Two', 'http://h.example/b.png?k=secret99', '/SomeUser/Secret99/101') + entry('Login Three', 'http://h.example/sports/c.png', '/live/sports/102.ts')
      + entry('Login Four', 'ftp://h.example/d.png', '/hls/index.m3u8') + entry('Login Five', 'http://h.example/e.png', '/live/SomeUser/Secret99/103.ts')
      + entry('Login Film', 'http://h.example/SomeUser/f.png', '/movie/SomeUser/Secret99/1.mp4') + entry('Login Show S01E01', 'http://h.example/SomeUser/s.png', '/series/SomeUser/Secret99/2.mp4'), 'audio/x-mpegurl');
  }
  // a list that loads once: after that the provider answers 401
  if (p === '/once.m3u') return once++ ? send(res, 401, {}) : send(res, 200, '#EXTM3U\n#EXTINF:-1,Once\nhttp://127.0.0.1:9190/hls/index.m3u8\n', 'audio/x-mpegurl');
  if ((m = /^\/live\/u\/p\/(\d+)\.m3u8$/.exec(p))) { res.writeHead(302, { location: '/hls/index.m3u8?tok=1' }); return res.end(); }
  if (/^\/hls\/index\.m3u8$/.test(p)) return send(res, 200, fs.readFileSync(path.join(D, 'hls/index.m3u8'), 'utf8'), 'application/vnd.apple.mpegurl');
  if ((m = /^\/hls\/(seg\d+\.ts)$/.exec(p))) return file(req, res, path.join(D, 'hls', m[1]), 'video/mp2t');
  if (p === '/flaky') return send(res, 200, flaky);
  if ((m = /^\/live\/u\/p\/(69[0-4])\.ts$/.exec(p))) return flakyLive(res, +m[1]);
  if (/^\/live\/u\/p\/\d+\.ts$/.test(p)) return file(req, res, path.join(D, 'live.ts'), 'video/mp2t');
  if ((m = /^\/(?:movie|series)\/u\/p\/(700[1-9])\.mp4$/.exec(p))) return flakyFile(req, res, +m[1]);
  if (/^\/(movie|series)\/u\/p\/\d+\.mp4$/.test(p)) return file(req, res, path.join(D, 'movie.mp4'), 'video/mp4');
  if (p === '/list.m3u') return send(res, 200, `#EXTM3U url-tvg="http://127.0.0.1:9190/xmltv.php?username=u&password=p"\n#EXTINF:-1 tvg-id="ch1.test" tvg-logo="" group-title="News",Plain One\nhttp://127.0.0.1:9190/hls/index.m3u8\n#EXTINF:-1 group-title="Films",Some Film 2020\nhttp://127.0.0.1:9190/movie/u/p/1.mp4\n#EXTINF:-1 group-title="Shows",Show X S01E01\nhttp://127.0.0.1:9190/series/u/p/2.mp4\n#EXTINF:-1 group-title="Shows",Show X S01E02\nhttp://127.0.0.1:9190/series/u/p/3.mp4\n`, 'audio/x-mpegurl');
  send(res, 404, { error: 'nope' });
}).listen(9190, '127.0.0.1', () => console.log('mock provider on 9190'));

