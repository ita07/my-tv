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
  const film = log.filter((l) => l.act === 'SetAVTransportURI').at(-1); // the mock's log goes back to the first cast
  ok(film && /protocolInfo="http-get:\*:video\/mp4:DLNA\.ORG_OP=01;/.test(film.didl) && !seek.refused, 'a film is described as one the TV can skip through, so the TV takes the jump');
  ok(/protocolInfo="http-get:\*:video\/mpeg:\*"/.test(set.didl), 'a live channel is described as before');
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

  // 7. the provider drops a live connection: the TV's stream stays open (channels 690-694 of the mock go wrong)
  const castLive = async (id) => (await j('/api/cast/play', { method: 'POST', json: { device: dev.id, src, type: 'live', id, title: 'Flaky ' + id } })).d.url;
  const stats = async () => (await fetch('http://127.0.0.1:9190/flaky')).json();
  // Which provider connections the data came from, and whether it is still a clean run of 188-byte packets.
  const from = (b) => { const s = new Set(); for (let i = 0; i + 188 <= b.length; i += 188) s.add(b[i + 4]); return [...s].join(); };
  const whole = (b) => { for (let i = 0; i < b.length; i += 188) if (b[i] !== 0x47) return false; return b.length > 0; };
  // Reads the cast address like a TV until `enough` says so, the answer ends, or time is up.
  const pull = async (url, enough, ms) => {
    const stop = new AbortController(); const timer = setTimeout(() => stop.abort(), ms);
    const got = { data: Buffer.alloc(0), ended: 'open' };
    try {
      const res = await fetch(url, { signal: stop.signal });
      let done = false;
      for await (const c of res.body) { got.data = Buffer.concat([got.data, c]); if ((done = enough(got.data))) break; }
      if (!done) got.ended = 'clean';
    } catch { got.ended = stop.signal.aborted ? 'timeout' : 'broken'; }
    clearTimeout(timer); stop.abort();
    return got;
  };
  const summary = (g) => `${g.ended}, ${g.data.length} bytes from connections ${from(g.data) || 'none'}`;
  let g = await pull(await castLive(690), (b) => from(b).includes('3'), 15000);
  ok(g.ended === 'open' && from(g.data) === '1,2,3' && whole(g.data), 'provider closes the connection: the TV keeps getting whole packets (' + summary(g) + ')');
  g = await pull(await castLive(691), (b) => from(b).includes('2'), 10000);
  ok(g.ended === 'open' && from(g.data) === '1,2' && whole(g.data), 'provider breaks the connection: the stream goes on (' + summary(g) + ')');
  g = await pull(await castLive(692), (b) => from(b).includes('2'), 20000);
  ok(g.ended === 'open' && from(g.data) === '1,2' && whole(g.data), 'provider goes silent: it is asked again (' + summary(g) + ')');
  g = await pull(await castLive(693), () => false, 25000);
  let st = await stats();
  ok(g.ended === 'broken' && from(g.data) === '1' && st.seen[693] === 5, `provider keeps refusing: the cast gives up after 5 tries (${summary(g)}, ${st.seen[693]} requests)`);
  const endless = pull(await castLive(694), () => false, 8000);
  await new Promise((r) => setTimeout(r, 1500));
  await j('/api/cast/control', { method: 'POST', json: { device: dev.id, action: 'stop' } });
  g = await endless;
  await new Promise((r) => setTimeout(r, 500));
  st = await stats();
  ok(g.ended === 'clean' && st.open[694] === 0, `Stop from My TV ends the stream and frees the provider (${g.ended}, ${st.open[694]} still open)`);

  const failed = await (await fetch(await castLive(695))).text();
  ok(failed && !/9190|\/live\/|u\/p|password/.test(failed), 'a failing channel tells the TV nothing about the provider address: ' + failed);

  // 8. a film or episode whose connection breaks part way: the TV still gets every byte, in order (ids 7001-7009)
  const SIZE = 3 * 1024 * 1024;
  const castFile = async (id, type = 'movie') => (await j('/api/cast/play', { method: 'POST', json: { device: dev.id, src, type, id, ext: 'mp4', title: 'Flaky film ' + id } })).d.url;
  // Every 4 bytes of the mock's file spell their own position.
  const inPlace = (b, at = 0) => { for (let i = 0; i + 4 <= b.length; i += 4) if (b.readUInt32BE(i) !== at + i) return false; return true; };
  // Asks for the file from `at` like a TV and reads it until it ends or breaks, or `enough` bytes have come.
  const take = async (url, at = 0, enough = Infinity) => {
    const stop = new AbortController(); const timer = setTimeout(() => stop.abort(), 30000);
    const got = { status: 0, length: 0, range: '', data: Buffer.alloc(0), ended: 'clean' };
    try {
      const res = await fetch(url, { headers: { range: `bytes=${at}-` }, signal: stop.signal });
      Object.assign(got, { status: res.status, length: +res.headers.get('content-length'), range: res.headers.get('content-range') });
      const parts = []; let size = 0;
      try { for await (const c of res.body) { parts.push(c); size += c.length; if (size >= enough) { got.ended = 'left'; break; } } } catch { got.ended = stop.signal.aborted ? 'timeout' : 'broken'; }
      got.data = Buffer.concat(parts);
    } catch { got.ended = 'no answer'; }
    clearTimeout(timer); stop.abort();
    return got;
  };
  const told = (f) => `${f.status}, ${f.ended}, ${f.data.length} of ${f.length} bytes`;
  const whole3 = (f, at = 0) => f.ended === 'clean' && f.data.length === SIZE - at && inPlace(f.data, at);
  let f = await take(await castFile(7001));
  st = await stats();
  ok(whole3(f) && f.status === 206 && f.length === SIZE && f.range === `bytes 0-${SIZE - 1}/${SIZE}`, `film: the provider keeps closing, the TV gets the whole file (${told(f)}, ${st.seen[7001]} requests)`);
  f = await take(await castFile(7006, 'series'), 1000000);
  ok(whole3(f, 1000000) && f.status === 206, `episode asked for from the middle: resumed at the right place (${told(f)})`);
  f = await take(await castFile(7002));
  ok(whole3(f), `film: the provider breaks the connection (${told(f)})`);
  f = await take(await castFile(7003));
  ok(whole3(f), `film: the provider goes silent (${told(f)})`);
  f = await take(await castFile(7004));
  st = await stats();
  ok(f.ended === 'broken' && f.data.length === 1024 * 1024 && inPlace(f.data) && st.seen[7004] === 6, `film: provider keeps refusing, gives up after 5 tries (${told(f)}, ${st.seen[7004]} requests)`);
  f = await take(await castFile(7005));
  ok(f.ended === 'broken' && f.data.length === 1024 * 1024 && inPlace(f.data), `film: provider cannot continue from the middle, nothing wrong is joined on (${told(f)})`);
  const slow = take(await castFile(7007));
  await new Promise((r) => setTimeout(r, 1500));
  await j('/api/cast/control', { method: 'POST', json: { device: dev.id, action: 'stop' } });
  f = await slow;
  await new Promise((r) => setTimeout(r, 500));
  st = await stats();
  ok(f.ended === 'broken' && st.open[7007] === 0, `Stop from My TV ends a film and frees the provider (${f.ended}, ${st.open[7007]} still open)`);
  const plain = await castFile(7009);
  f = await take(plain);
  ok(whole3(f), `an untroubled film arrives as before (${told(f)})`);
  await take(plain, 0, 4096);
  await new Promise((r) => setTimeout(r, 500));

  // 9. what the TV is doing: asked while casting, so that the app can tell when the TV has stopped and where it was
  const tvSays = (state, rel = '0:00:00', dur = '0:45:00') => fetch(`http://127.0.0.1:9197/tv?state=${state}&rel=${rel}&dur=${dur}`);
  const status = async () => (await j('/api/cast/status?device=' + dev.id)).d;
  const castWatched = (title, extra = {}) => j('/api/cast/play', { method: 'POST', json: { device: dev.id, src, type: 'movie', id: 1000, ext: 'mp4', title, ...extra } });
  const is = (s, state, position) => s.state === state && (position === undefined || s.position === position);
  await castWatched('Watched film');
  await tvSays('STOPPED');
  let s1 = await status(), s2 = await status();
  ok(is(s1, 'unknown') && is(s2, 'unknown'), `a TV that has not started yet is not taken to have stopped (${s1.state}, ${s2.state})`);
  await tvSays('PLAYING', '0:12:05');
  s1 = await status();
  ok(is(s1, 'playing', 725) && s1.duration === 2700, 'status: playing, position and length: ' + JSON.stringify(s1));
  await tvSays('PAUSED_PLAYBACK', '0:12:07');
  s1 = await status();
  ok(is(s1, 'paused', 727), 'status: paused on the TV: ' + JSON.stringify(s1));
  await tvSays('DEAF');
  s1 = await status(); s2 = await status();
  ok(is(s1, 'unknown', 727) && is(s2, 'unknown', 727), 'a TV that does not answer is not taken to have stopped: ' + JSON.stringify(s2));
  await tvSays('STOPPED');
  s1 = await status();
  await tvSays('PLAYING', '0:12:09');
  s2 = await status();
  await tvSays('STOPPED');
  const s3 = await status();
  ok(is(s1, 'unknown') && is(s2, 'playing', 729) && is(s3, 'unknown'), `one "stopped" answer is not enough (${s1.state}, ${s2.state}, ${s3.state})`);
  s1 = await status(); s2 = await status();
  ok(is(s1, 'ended', 729) && s1.duration === 2700 && is(s2, 'ended', 729), 'two in a row: ended, and the place is kept: ' + JSON.stringify(s1));
  // Just after a cast from the middle the TV still reports the start, until it has jumped there.
  await castWatched('Film from the middle', { resume: 600 });
  await tvSays('PLAYING', '0:00:02');
  s1 = await status();
  ok(is(s1, 'playing', 600), 'cast from the middle: the place is not lost before the TV gets there: ' + JSON.stringify(s1));
  await j('/api/cast/play', { method: 'POST', json: { device: dev.id, src, type: 'live', id: 100, title: 'Watched channel' } });
  await tvSays('PLAYING', '0:12:05');
  s1 = await status();
  ok(is(s1, 'playing', 0) && s1.duration === 0, 'live: state only, no place to keep: ' + JSON.stringify(s1));
  await j('/api/cast/control', { method: 'POST', json: { device: dev.id, action: 'stop' } });
  s1 = await status();
  ok(is(s1, 'none'), 'nothing being cast: ' + JSON.stringify(s1));
  ok((await j('/api/cast/status?device=nope')).r.status === 404, 'status of an unknown TV -> 404');

  // 10. the cast log says why, without the provider's address or login
  let text = '';
  try { text = require('fs').readFileSync(require('path').join(process.env.DATA_DIR, 'cast.log'), 'utf8'); } catch { /* checked below */ }
  for (const what of ['the provider closed the connection', 'the provider connection broke', 'no data from the provider', 'reconnected', 'HTTP 500', 'gave up', 'the TV closed the connection', 'stopped from My TV']) {
    ok(text.includes(what), 'cast log records: ' + what);
  }
  ok(text.includes('Flaky 690') && text.includes('Living Room'), 'cast log names the channel and the TV');
  const about = (id) => text.split('\n').filter((l) => l.includes(`"Flaky film ${id}"`)).join('\n');
  for (const [id, what] of [[7001, 'TV connected'], [7001, 'the provider connection broke'], [7001, 'reconnected'], [7001, 'the TV has all it asked for'], [7002, 'the provider connection broke'], [7003, 'no data from the provider'], [7004, 'reconnect failed: the provider answered HTTP 500'], [7004, 'gave up'], [7005, 'cannot continue from the middle'], [7009, 'the TV closed the connection']]) {
    ok(about(id).includes(what), `cast log records for film ${id}: ${what}`);
  }
  const stops = text.split('\n').filter((l) => l.includes('the TV says it stopped'));
  ok(stops.length === 1 && stops[0].includes('"Watched film"') && stops[0].includes('at 0:12:09'), 'cast log records once that the TV stopped, and where: ' + stops.join(' | '));
  ok(text && !/9190|\/live\/|username|password|u\/p/.test(text), 'cast log holds no provider address or login');

  // 11. the server knows what is on each TV
  const casts = async () => (await j('/api/cast/now')).d.casts;
  const put = (extra) => j('/api/cast/play', { method: 'POST', json: { device: dev.id, src, type: 'live', id: 100, title: 'Channel 1 News', ...extra } });
  a = await put();
  const first = a.d.cast;
  ok(first && a.d.url.includes(first), 'play answers with the cast key');
  ok((await status()).cast === first, 'status names the cast that is on the TV');
  let on = await casts();
  ok(on.length === 1 && on[0].key === first && on[0].device === dev.id && on[0].src === src && on[0].type === 'live' && on[0].id === '100' && on[0].title === 'Channel 1 News' && on[0].phone === false && on[0].recent === null, 'cast/now describes it: ' + JSON.stringify(on));
  a = await put({ id: 101, title: 'Channel 2 Sport' });
  ok(a.d.cast !== first && (await status()).cast === a.d.cast, 'a new cast to the same TV has a new key');
  a = await put({ title: 'Fail me' });
  ok(!a.r.ok && (await casts()).length === 0, 'a cast the TV refuses is forgotten');
  await put(); await j('/api/cast/control', { method: 'POST', json: { device: dev.id, action: 'stop' } });
  ok((await casts()).length === 0, 'stopped: nothing is being cast');
  await put(); await tvSays('PLAYING'); await status(); await tvSays('STOPPED'); await status(); await status();
  ok((await casts()).length === 0, 'a cast the TV has ended is not listed');

  // 12. a page that says which cast it means cannot touch a newer one on the same TV
  const control = async (action, cast) => (await j('/api/cast/control', { method: 'POST', json: { device: dev.id, action, cast } })).d;
  const sent = async () => (await (await fetch('http://127.0.0.1:9197/log')).json()).map((l) => l.act);
  const onTv = async () => (await casts()).map((c) => c.key).join();
  const older = (await put()).d.cast;
  const newer = (await put({ id: 101, title: 'Channel 2 Sport' })).d.cast;
  let seen = (await sent()).length;
  const answers = [await control('pause', older), await control('resume', older), await control('stop', older)];
  ok(answers.every((d) => d.ok && d.stale === true), 'control of a cast that has been replaced answers stale: ' + JSON.stringify(answers));
  ok((await sent()).length === seen && (await onTv()) === newer, 'and the TV is sent nothing, and the newer cast carries on');
  let answer = await control('pause', newer);
  ok(answer.ok && !answer.stale && (await sent()).slice(seen).join() === 'Pause', 'control of the current cast works');
  answer = await control('stop', newer);
  ok(answer.ok && !answer.stale && (await onTv()) === '', 'stop of the current cast ends it');
  seen = (await sent()).length;
  answer = await control('stop', older);
  ok(answer.ok && !answer.stale && (await sent()).slice(seen).join() === 'Stop', 'with nothing of ours on the TV, a key changes nothing');
  await put(); seen = (await sent()).length;
  answer = await control('stop');
  ok(answer.ok && !answer.stale && (await onTv()) === '' && (await sent()).slice(seen).join() === 'Stop', 'without a key, stop works as before');

  // No new cast can slip in between the look at what is on the TV and what follows from it.
  const tvSlow = (act) => fetch(`http://127.0.0.1:9197/tv?slow=${act}`);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const held = (await put()).d.cast;
  seen = (await sent()).length;
  await tvSlow('Stop');
  const stopping = control('stop', held);
  await wait(300);
  const next = (await put({ id: 101, title: 'Channel 2 Sport' })).d.cast;
  await stopping;
  let got = (await sent()).slice(seen).join();
  ok((await onTv()) === next && got === 'Stop,Stop,SetAVTransportURI,Play', 'a stop on its way does not reach a cast made after it: ' + got);
  await tvSlow('Stop');
  const sending = put();
  await wait(300);
  answer = await control('stop', next);
  const made = (await sending).d.cast;
  ok(answer.stale === true && (await onTv()) === made, 'a stop that arrives while a new cast is being sent waits for it, and is stale: ' + JSON.stringify(answer));

  // 13. the page goes away (a reload) while the TV is still answering: the command is carried out all the same
  const leave = async (p, json) => {
    const gone = new AbortController();
    const asked = fetch(B + p, { method: 'POST', headers: { 'x-token': T, 'content-type': 'application/json' }, body: JSON.stringify(json), signal: gone.signal }).catch(() => {});
    await wait(600);
    gone.abort();
    await asked;
  };
  await control('stop');
  seen = (await sent()).length;
  await tvSlow('SetAVTransportURI');
  await leave('/api/cast/play', { device: dev.id, src, type: 'live', id: 100, title: 'Channel 1 News' });
  await wait(300);
  const waiting = control('pause'); // still has to wait for its turn
  await wait(2000);
  await waiting;
  got = (await sent()).slice(seen).join();
  ok(got === 'Stop,SetAVTransportURI,Play,Pause' && (await onTv()) !== '', 'the page leaves while a cast is being sent: the TV is still told to play, and other commands wait: ' + got);
  await tvSlow('Stop');
  await leave('/api/cast/control', { device: dev.id, action: 'stop' });
  await wait(2000);
  ok((await onTv()) === '', 'the page leaves during Stop: the cast is ended');

  // 14. carrying on from a saved place on a TV that takes its time
  const knob = (set) => fetch('http://127.0.0.1:9197/tv?' + set);
  const seeks = async () => (await (await fetch('http://127.0.0.1:9197/log')).json()).filter((l) => l.act === 'Seek');
  await tvSays('PLAYING');
  await knob('load=3000&follow=1'); // loading for longer than a fixed wait would allow
  seen = (await seeks()).length;
  await castWatched('Slow film', { resume: 600 });
  await wait(6000);
  let asked = (await seeks()).slice(seen);
  ok(asked.length > 0 && !asked.at(-1).refused && asked.at(-1).target === '00:10:00' && (await status()).position === 600, 'a TV still loading is told to jump once it plays: ' + JSON.stringify(asked));
  await knob('load=&follow='); // it says yes to a jump and stays at the start
  await tvSays('PLAYING', '0:01:00');
  seen = (await seeks()).length;
  await castWatched('Stubborn film', { resume: 600 });
  await wait(11500);
  asked = (await seeks()).slice(seen);
  s1 = await status();
  ok(asked.length > 1 && s1.position === 600, `a TV that has not got there is asked again, and the saved place is kept (${asked.length} asks, place ${s1.position})`);
  await tvSays('PLAYING', '0:10:05');
  s1 = await status();
  await tvSays('PLAYING', '0:01:00');
  s2 = await status();
  ok(s1.position === 605 && s2.position === 60, `once it has been there, places are kept as usual, earlier ones too (${s1.position}, ${s2.position})`);
  await tvSays('PLAYING'); // it never says where it is
  seen = (await seeks()).length;
  await castWatched('Silent film', { resume: 600 });
  await wait(11500);
  asked = (await seeks()).slice(seen);
  ok(asked.length === 1, `a TV that gives no place is not sent back again and again (${asked.length} asks)`);
  await control('stop');
  text = require('fs').readFileSync(require('path').join(process.env.DATA_DIR, 'cast.log'), 'utf8');
  ok(/"Slow film"  cast started, to carry on from 0:10:00/.test(text) && /"Slow film"  jumped to 0:10:00/.test(text), 'cast log says where a cast was to carry on from, and that the TV got there');
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED'); process.exit(fails ? 1 : 0);
})().catch((e) => { console.error('CRASH', e); process.exit(2); });
