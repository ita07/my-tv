// Mock DLNA MediaRenderer ("Living Room TV") for testing cast. Not part of the app.
const http = require('http'), dgram = require('dgram'), os = require('os');
const PORT = 9197;
const log = [];
const nics = Object.values(os.networkInterfaces()).flat().filter((a) => a.family === 'IPv4' && !a.internal);
// Prefer a real network address: a VPN adapter that is not connected (169.254.x.x) can be listed first.
const lan = nics.find((a) => !a.address.startsWith('169.254.')) || nics[0];
const HOST = lan ? lan.address : '127.0.0.1';
const unesc = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const desc = `<?xml version="1.0"?><root xmlns="urn:schemas-upnp-org:device-1-0"><device><deviceType>urn:schemas-upnp-org:device:MediaRenderer:1</deviceType><friendlyName>[TV] Living Room Samsung</friendlyName><manufacturer>Samsung Electronics</manufacturer><modelName>UE55-MOCK</modelName><UDN>uuid:mock-tv-1234</UDN><serviceList><service><serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType><serviceId>urn:upnp-org:serviceId:AVTransport</serviceId><controlURL>/AVT/ctl</controlURL></service></serviceList></device></root>`;
// What the TV says when asked what it is doing. A test can set it: /tv?state=STOPPED&rel=0:12:05&dur=0:45:00
// (state=DEAF: the questions are not answered).
const tv = { state: 'NO_MEDIA_PRESENT', rel: '0:00:00', dur: '0:00:00' };
const AFTER = { SetAVTransportURI: 'STOPPED', Play: 'PLAYING', Pause: 'PAUSED_PLAYBACK', Stop: 'STOPPED' };
const answer = (res, act, inner = '') => {
  res.writeHead(200, { 'content-type': 'text/xml' });
  res.end(`<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:${act}Response>${inner}</u:${act}Response></s:Body></s:Envelope>`);
};
http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/dmr') { res.writeHead(200, { 'content-type': 'text/xml' }); return res.end(desc); }
  if (req.url === '/log') { res.end(JSON.stringify(log)); return; }
  if (req.url.startsWith('/tv?')) { Object.assign(tv, Object.fromEntries(new URL(req.url, 'http://x').searchParams)); return res.end('ok'); }
  if (req.method === 'POST' && req.url === '/AVT/ctl') {
    let body = ''; req.on('data', (c) => (body += c));
    req.on('end', async () => {
      const act = /#(\w+)"/.exec(req.headers.soapaction || '')[1];
      if (act === 'GetTransportInfo' || act === 'GetPositionInfo') {
        if (tv.state === 'DEAF') { res.writeHead(500); return res.end(); }
        return answer(res, act, act === 'GetTransportInfo' ? `<CurrentTransportState>${tv.state}</CurrentTransportState>` : `<TrackDuration>${tv.dur}</TrackDuration><RelTime>${tv.rel}</RelTime>`);
      }
      if (AFTER[act]) tv.state = AFTER[act];
      const entry = { act };
      if (act === 'SetAVTransportURI') {
        entry.uri = unesc(/<CurrentURI>([\s\S]*?)<\/CurrentURI>/.exec(body)[1]);
        entry.didl = unesc(/<CurrentURIMetaData>([\s\S]*?)<\/CurrentURIMetaData>/.exec(body)[1]);
        entry.hasTitle = /<dc:title>.+<\/dc:title>/.test(entry.didl);
      }
      if (act === 'Seek') entry.target = /<Target>(.*?)<\/Target>/.exec(body)[1];
      if (act === 'Play' && log.length) {
        const last = [...log].reverse().find((l) => l.uri);
        // Casts titled "Flaky ..." are pulled by the test itself, so that the TV does not use up provider connections.
        if (last && !/<dc:title>Flaky/.test(last.didl)) { // behave like a TV: HEAD, then GET with a range
          try {
            const h = await fetch(last.uri, { method: 'HEAD' }); entry.head = { status: h.status, type: h.headers.get('content-type'), dlna: h.headers.get('transfermode.dlna.org') };
            const g = await fetch(last.uri, { headers: { range: 'bytes=0-65535' } });
            // A TV does not wait for a live stream to end: take the first part and hang up.
            const parts = []; let size = 0;
            for await (const c of g.body) { parts.push(c); size += c.length; if (size >= 65536) break; }
            const buf = Buffer.concat(parts);
            entry.get = { status: g.status, bytes: buf.length, tsSync: buf[0] === 0x47 };
          } catch (e) { entry.fetchError = e.message; }
        }
      }
      log.push(entry);
      if (/Fail/.test(body)) { res.writeHead(500); return res.end('<e><errorDescription>Mock failure</errorDescription></e>'); }
      answer(res, act);
    });
    return;
  }
  res.writeHead(404); res.end();
}).listen(PORT, '0.0.0.0', () => console.log('mock TV on', PORT, 'lan', HOST));

// SSDP responder
const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
s.on('error', (e) => console.log('ssdp error', e.message));
s.on('message', (msg, r) => {
  if (!/M-SEARCH/.test(msg.toString()) || !/MediaRenderer|AVTransport|ssdp:all/.test(msg.toString())) return;
  const reply = Buffer.from(`HTTP/1.1 200 OK\r\nCACHE-CONTROL: max-age=1800\r\nEXT:\r\nLOCATION: http://${HOST}:${PORT}/dmr\r\nSERVER: Mock/1.0 UPnP/1.0\r\nST: urn:schemas-upnp-org:device:MediaRenderer:1\r\nUSN: uuid:mock-tv-1234::urn:schemas-upnp-org:device:MediaRenderer:1\r\n\r\n`);
  s.send(reply, r.port, r.address);
});
s.bind(1900, '0.0.0.0', () => {
  // Join on every adapter: with none named, Windows picks one, and a search sent on another one goes unheard.
  let joined = 0;
  for (const a of nics.length ? nics : [{}]) {
    try { s.addMembership('239.255.255.250', a.address); joined++; } catch (e) { console.log('membership', a.address, e.message); }
  }
  if (joined) console.log('ssdp responder up');
});
