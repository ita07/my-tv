// Heavy mock provider for UI checks: 100k live channels with logos, 1000 categories, 10k-channel EPG (port 9191).
// Not part of the app. Based on tests/mock/mock2.js.
// Heavy mock provider for performance testing (not part of the app).
const http = require('http'), fs = require('fs'), path = require('path');
const D = require('path').resolve(__dirname, '../../../tests/mock');
const now = Math.floor(Date.now() / 1000);
const p2 = (n) => String(n).padStart(2, '0');
const fmt = (t) => { const d = new Date(t * 1000); return `${d.getUTCFullYear()}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}${p2(d.getUTCHours())}${p2(d.getUTCMinutes())}00 +0000`; };
const cats = Array.from({ length: 1000 }, (_, i) => ({ category_id: String(i + 1), category_name: `Category ${i + 1} of the provider list` }));
const live = Array.from({ length: 100000 }, (_, i) => ({ stream_id: 100 + i, name: `Channel ${i + 1} ${['News', 'Sport', 'Kids'][i % 3]}`, category_id: String((i % 1000) + 1), stream_icon: 'http://127.0.0.1:9191/logo/' + (i % 400) + '.png', epg_channel_id: i < 10000 ? `ch${i + 1}.test` : '', added: String(now - i) }));
const vod = Array.from({ length: 50000 }, (_, i) => ({ stream_id: 200000 + i, name: `Movie ${i} (${1960 + (i % 65)})`, category_id: String((i % 1000) + 1), stream_icon: '', rating_5based: ((i % 10) / 2).toFixed(1), added: String(now - i * 7), container_extension: 'mp4' }));
const series = Array.from({ length: 5000 }, (_, i) => ({ series_id: 300000 + i, name: `Series ${i}`, category_id: String((i % 1000) + 1), cover: '', rating_5based: '3.5', last_modified: String(now - i * 9), releaseDate: `${1980 + (i % 45)}-01-01` }));
const progs = (id) => { let o = ''; let t = Math.floor(now / 1800) * 1800 - 3 * 3600; for (let k = 0; k < 48; k++) { o += `<programme start="${fmt(t)}" stop="${fmt(t + 1800)}" channel="ch${id}.test"><title>Show ${k} on ${id}</title><desc>Description of show ${k} on channel ${id}. Lorem ipsum dolor sit amet.</desc></programme>\n`; t += 1800; } return o; };
const send = (res, code, body, type = 'application/json') => { res.writeHead(code, { 'content-type': type }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
function file(req, res, p, type) {
  const st = fs.statSync(p); const r = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  let s = 0, e = st.size - 1, code = 200; const h = { 'content-type': type, 'accept-ranges': 'bytes' };
  if (r) { s = +r[1] || 0; if (r[2]) e = +r[2]; code = 206; h['content-range'] = `bytes ${s}-${e}/${st.size}`; }
  h['content-length'] = e - s + 1; res.writeHead(code, h); fs.createReadStream(p, { start: s, end: e }).pipe(res);
}
http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x'); const p = u.pathname; const a = u.searchParams.get('action');
  if (p.startsWith('/logo/')) { setTimeout(() => { res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=3600' }); res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAT0lEQVR4nO3PQQ0AIBDAsAP/nnEBPkJoFSzZ3Z3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3dHQAAAP//AwBXzQ3oAAAAAElFTkSuQmCC', 'base64')); }, 70); return; }
  if (p === '/player_api.php') {
    if (u.searchParams.get('username') !== 'u' || u.searchParams.get('password') !== 'p') return send(res, 200, { user_info: { auth: 0 } });
    if (!a) return send(res, 200, { user_info: { auth: 1, status: 'Active', max_connections: '2', active_cons: '0' }, server_info: {} });
    if (/categories/.test(a)) return send(res, 200, cats);
    if (a === 'get_live_streams') return send(res, 200, live);
    if (a === 'get_vod_streams') return send(res, 200, vod);
    if (a === 'get_series') return send(res, 200, series);
  }
  if (p === '/xmltv.php') {
    res.writeHead(200, { 'content-type': 'application/xml' }); res.write('<?xml version="1.0"?><tv>');
    for (let i = 1; i <= 10000; i++) res.write(`<channel id="ch${i}.test"><display-name>Channel ${i}</display-name></channel>`);
    let i = 1; const pump = () => { while (i <= 10000) { if (!res.write(progs(i++))) return res.once('drain', pump); } res.end('</tv>'); }; return pump();
  }
  if (/^\/live\/u\/p\/\d+\.m3u8$/.test(p)) { res.writeHead(302, { location: '/hls/index.m3u8' }); return res.end(); }
  if (p === '/hls/index.m3u8') return send(res, 200, fs.readFileSync(path.join(D, 'hls/index.m3u8'), 'utf8'), 'application/vnd.apple.mpegurl');
  let m;
  if ((m = /^\/hls\/(seg\d+\.ts)$/.exec(p))) return file(req, res, path.join(D, 'hls', m[1]), 'video/mp2t');
  send(res, 404, { error: 'nope' });
}).listen(9191, '127.0.0.1', () => console.log('heavy mock on 9191'));
