// Counting provider front for share tests: streams live.ts slowly in a loop, counts upstream connections,
// forwards everything else to mock.js (9190). Port 9193.
const http = require('http'), fs = require('fs'), path = require('path');
const live = fs.readFileSync(path.join(__dirname, 'live.ts'));
const st = { activeTs: 0, totalTs: 0, hits: {} };
http.createServer((req, res) => {
  const p = req.url.split('?')[0];
  if (p === '/count') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(st)); }
  if (/^\/live\/u\/p\/\d+\.ts$/.test(p)) {
    st.activeTs++; st.totalTs++;
    res.writeHead(200, { 'content-type': 'video/mp2t' });
    let off = 0, dead = false;
    const tick = () => {
      if (dead) return;
      const end = Math.min(off + 94000, live.length); // ~1.5 MB/s like a busy HD channel
      const ok = res.write(live.subarray(off, end)); off = end >= live.length ? 0 : end;
      setTimeout(tick, ok ? 60 : 200);
    };
    req.on('close', () => { if (!dead) { dead = true; st.activeTs--; } });
    return tick();
  }
  if (p === '/list.m3u') { res.writeHead(200, { 'content-type': 'audio/x-mpegurl' }); return res.end('#EXTM3U\n#EXTINF:-1 tvg-id="h1" group-title="Live",HLS Channel\nhttp://127.0.0.1:9193/hls/index.m3u8\n'); }
  st.hits[p] = (st.hits[p] || 0) + 1;
  const up = http.request({ host: '127.0.0.1', port: 9190, path: req.url, method: req.method, headers: { ...req.headers, host: '127.0.0.1:9190' } }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
  up.on('error', () => { res.writeHead(502); res.end(); });
  req.pipe(up);
}).listen(9193, '127.0.0.1', () => console.log('mock3 on 9193'));
