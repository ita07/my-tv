const fs = require('fs'), http = require('http'), net = require('net'), path = require('path');
const B = process.env.BASE, RP = +process.env.REMOTE_PORT, SEED = 'a'.repeat(32);
let fails = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const seen = []; // every answer the remote's port gave, checked for secrets at the end
// a request to the remote's port, with any headers (fetch cannot set Host)
const raw = (p, { key, headers = {}, method = 'GET', body, port = RP } = {}) => new Promise((done) => {
  const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: { ...(key ? { 'x-key': key } : {}), ...headers } }, (x) => {
    let text = ''; x.on('data', (c) => (text += c));
    x.on('end', () => { if (p !== '/') seen.push(text); let d = {}; try { d = JSON.parse(text); } catch { /* not JSON */ } done({ status: x.statusCode, headers: x.headers, text, d }); });
  });
  r.on('error', (e) => done({ status: 0, text: e.code, d: {} }));
  r.end(body);
});
(async () => {
  const T = (await (await fetch(B + '/api/boot')).json()).token;
  const j = async (p, o = {}) => { const r = await fetch(B + p, { ...o, headers: { 'x-token': T, 'content-type': 'application/json' }, body: o.json ? JSON.stringify(o.json) : undefined }); return { r, d: await r.json().catch(() => ({})) }; };

  // 1. the door
  ok((await raw('/api/hello', { key: SEED })).status === 200, 'left on: listening at start-up with the saved key');
  const none = await raw('/api/favorites', { key: SEED });
  ok(none.status === 404 && none.d.error === 'Add a playlist on the PC first.', 'no playlist: nothing to list');
  const src = (await j('/api/sources', { method: 'POST', json: { name: 'Mock', link: 'http://127.0.0.1:9190/get.php?username=u&password=p' } })).d.source.id;
  let r = await raw('/api/hello', { key: SEED });
  ok(r.d.playlist === src && r.d.name === 'Mock' && !r.headers['access-control-allow-origin'], 'hello: the active playlist, no CORS');
  // a playlist added without a name is called after the provider's host, which the phone is not told
  const unnamed = (await j('/api/sources', { method: 'POST', json: { link: 'http://127.0.0.1:9190/get.php?username=u&password=p' } })).d.source;
  r = await raw('/api/hello', { key: SEED });
  ok(unnamed.name === '127.0.0.1' && r.d.playlist === unnamed.id && r.d.name === 'Playlist', 'hello: a name that is the provider host is not passed on');
  await j('/api/sources/' + unnamed.id, { method: 'DELETE' });
  // an uploaded file is often named after the account
  const list = '#EXTM3U\n#EXTINF:-1,One\nhttp://127.0.0.1:9190/hls/index.m3u8\n';
  const file = (await (await fetch(B + '/api/sources/file?name=tv_channels_someuser_plus.m3u', { method: 'POST', headers: { 'x-token': T }, body: list })).json()).source;
  r = await raw('/api/hello', { key: SEED });
  ok(file.name === 'tv_channels_someuser_plus' && r.d.playlist === file.id && r.d.name === 'Playlist' && !r.text.includes('someuser'), 'hello: the name of an uploaded file is not passed on');
  await j('/api/sources/' + file.id, { method: 'DELETE' });
  // a typed name can hold the host or the login; a login under 4 characters counts as a whole word only
  const m3u = 'http://127.0.0.1:9190/list.m3u?username=SomeUser&password=Letmein9', xtream = 'http://127.0.0.1:9190/get.php?username=u&password=p';
  for (const [name, link, shown, what] of [
    ['Home 127.0.0.1:9190', m3u, 'Playlist', 'holds the host'],
    ['someuser main', m3u, 'Playlist', 'holds the username'],
    ['Backup LETMEIN9', m3u, 'Playlist', 'holds the password'],
    ['mylogin main', 'http://MyLogin:x1@127.0.0.1:9190/list.m3u', 'Playlist', 'holds a username written before the host'],
    ['someuser den', 'http://127.0.0.1:9190/list.m3u?user=SomeUser&pass=Letmein9', 'Playlist', 'holds a username given as user='],
    ['Den letmein9', 'http://127.0.0.1:9190/list.m3u?user=SomeUser&pass=Letmein9', 'Playlist', 'holds a password given as pass='],
    ['Account U', xtream, 'Playlist', 'holds a short login as a word'],
    ['Sofa pop up', xtream, 'Sofa pop up', 'has a short login only inside words'],
  ]) {
    const added = (await j('/api/sources', { method: 'POST', json: { name, link } })).d.source;
    r = await raw('/api/hello', { key: SEED });
    ok(r.d.playlist === added.id && r.d.name === shown, `hello: "${name}" ${what}: ${r.d.name}`);
    await j('/api/sources/' + added.id, { method: 'DELETE' });
  }
  await j('/api/active', { method: 'POST', json: { id: src } });
  ok((await raw('/api/hello')).status === 401, 'no key refused');
  ok((await raw('/api/hello', { key: 'b'.repeat(32) })).status === 401, 'wrong key refused');
  r = await raw('/');
  ok(r.status === 200 && /text\/html/.test(r.headers['content-type']) && /default-src 'self'/.test(r.headers['content-security-policy']), 'the page needs no key');
  for (const host of ['evil.example', 'localhost']) ok((await raw('/api/hello', { key: SEED, headers: { host } })).status === 403, 'Host ' + host + ' refused');
  for (const p of ['/api/boot', `/api/link?src=${src}&type=live&id=100`, '/api/sources', '/api/state', '/js/app.js', '/p?t=x&u=x']) ok((await raw(p, { key: SEED })).status === 404, 'not on this port: ' + p.split('?')[0]);
  ok((await raw('/api/control', { key: SEED, method: 'POST', body: 'x'.repeat(5000) })).status === 413, 'big body refused');
  ok((await raw('/api/hello', { key: SEED, method: 'DELETE' })).status === 405, 'only GET and POST');

  // 2. the switch
  let s = (await j('/api/remote')).d;
  ok(s.on && new RegExp(`^http://\\d+\\.\\d+\\.\\d+\\.\\d+:${RP}/#${SEED}$`).test(s.url) && s.qr.includes('<svg'), 'status: address with the key, and a QR code: ' + s.url);
  // a request with the old key whose body is still on its way when the key changes
  let held;
  const late = new Promise((done) => {
    held = http.request({ host: '127.0.0.1', port: RP, path: '/api/hello', agent: false, headers: { 'x-key': SEED, 'content-length': '2' } }, (x) => { x.resume(); done(x.statusCode); });
    held.on('error', () => done(0));
    held.flushHeaders();
  });
  await new Promise((done) => setTimeout(done, 300));
  s = (await j('/api/remote/reset', { method: 'POST' })).d;
  held.end('{}');
  ok((await late) === 401, 'forget all phones: a request still arriving is refused too');
  const fresh = s.url.split('#')[1];
  ok(fresh !== SEED && (await raw('/api/hello', { key: SEED })).status === 401 && (await raw('/api/hello', { key: fresh })).status === 200, 'forget all phones: a new key');
  s = (await j('/api/remote', { method: 'POST', json: { on: false } })).d;
  ok(!s.on && s.url === null && [0, 404].includes((await raw('/api/hello', { key: fresh })).status), 'off: refused');
  const dir = process.env.DATA_DIR;
  ok(JSON.parse(fs.readFileSync(path.join(dir, 'remote.json'), 'utf8')).on === false, 'the switch is saved');
  const db = path.join(dir, 'db.json');
  ok(!fs.existsSync(db) || !fs.readFileSync(db, 'utf8').includes(fresh), 'the key is not in db.json');
  const blocker = net.createServer(); await new Promise((done) => blocker.listen(RP, '0.0.0.0', done));
  s = (await j('/api/remote', { method: 'POST', json: { on: true } })).d;
  const port = +new URL(s.url).port;
  ok(port !== RP && (await raw('/api/hello', { key: fresh, port })).status === 200, 'port taken: another one, and the address says so');
  await j('/api/remote', { method: 'POST', json: { on: false } });
  await new Promise((done) => blocker.close(done));

  // 3. what the phone may see
  const KEY = (await j('/api/remote', { method: 'POST', json: { on: true } })).d.url.split('#')[1];
  const get = async (p) => (await raw(p, { key: KEY })).d;
  const pin = (json) => j('/api/pin', { method: 'POST', json });
  const state = (locked) => j('/api/state', { method: 'PUT', json: {
    fav: { [src]: { live: ['100', '102'], movie: ['1000'], series: ['500'] } }, locked: { [src]: locked },
    recents: { [src]: [{ type: 'movie', id: 1000, n: 'Movie A0 (1990)', l: '', x: 'mp4', pos: 75, dur: 600 },
      { type: 'series', id: 500, n: 'Series 1', l: '', pos: 30, dur: 200, ep: { i: 9001, x: 'mp4', t: 'Pilot 1', season: 1, num: 1 } }] } } });
  await pin({ action: 'set', pin: '1234' });
  await state(['live:3']);
  const ids = (l) => l.map((x) => x.id).join();
  let f = await get('/api/favorites');
  ok(f.playlist === src && ids(f.live) === '100' && f.live[0].type === 'live' && f.live[0].name === 'Channel 1 News' && f.live[0].logo === 'http://logos.example/1.png', 'favourites, without the locked channel');
  ok(f.movie[0].saved === 75 && f.series[0].type === 'series', 'saved place and series');
  let rc = await get('/api/recent');
  ok(ids(rc.items) === '1000,500' && rc.items[1].episode === '9001' && rc.items[1].label === 'S1·E1' && rc.items[1].saved === 30 && rc.items[1].dur === 200, 'continue watching');
  let q = await get('/api/search?q=CHANNEL');
  ok(q.live.length === 50 && q.live.every((x) => (+x.id - 100) % 3 !== 2), 'search: any capitals, 50 at most, nothing locked');
  q = await get('/api/search?q=c');
  ok(!q.live.length && !q.movie.length && !q.series.length, 'one letter finds nothing');
  q = await get('/api/search?q=channel%202%20sport');
  ok(q.live.find((x) => x.id === '101').logo === '', 'a logo address with the login in it is left out');
  let se = await get('/api/series?id=500');
  ok(se.name === 'Series 1' && se.seasons.length === 2 && ids(se.seasons[0].eps) === '9001,9002,9003' && se.seasons[0].eps[0].saved === 30 && se.seasons[0].eps[1].saved === 0, 'episodes');
  await state(['live:3', 'series:1']);
  f = await get('/api/favorites'); rc = await get('/api/recent');
  ok(!f.series.length && ids(rc.items) === '1000' && (await raw('/api/series?id=500', { key: KEY })).status === 404, 'a locked series is nowhere');
  await pin({ action: 'clear', pin: '1234' });
  ok(ids((await get('/api/favorites')).live) === '100,102', 'no PIN: nothing is locked');
  r = await raw('/api/series?id=12345', { key: KEY });
  ok(r.status === 404 && r.d.error === 'That is not in the list any more.', 'a series that is not there');
  await j('/api/sources', { method: 'POST', json: { name: 'Accents', link: 'http://127.0.0.1:9190/accents.m3u' } });
  const gr = (await get('/api/search?q=' + encodeURIComponent('ελλαδα'))).live;
  const fr = (await get('/api/search?q=CAFE')).live;
  ok(gr[0]?.name === 'Ελλάδα TV' && fr[0]?.name === 'Café Uno' && fr[0].logo === '', 'search ignores accents; M3U logos with a login are left out');
  // a login in the path of the streams: a file, and a link, that do not say it in any other way
  const pathLink = 'http://127.0.0.1:9190/SomeUser/Secret99/list.m3u';
  const uploaded = (await (await fetch(B + '/api/sources/file?name=paths.m3u', { method: 'POST', headers: { 'x-token': T }, body: await (await fetch(pathLink)).text() })).json()).source.id;
  const linked = (await j('/api/sources', { method: 'POST', json: { name: 'Paths', link: pathLink } })).d.source.id;
  for (const [id, what] of [[uploaded, 'uploaded file'], [linked, 'link with the login in its path']]) {
    await j('/api/active', { method: 'POST', json: { id } });
    q = await get('/api/search?q=login');
    const logos = Object.fromEntries([...q.live, ...q.movie, ...q.series].map((x) => [x.name, x.logo]));
    ok(['Login One', 'Login Two', 'Login Film', 'Login Show'].every((name) => logos[name] === ''), what + ': logos with the login of the stream are left out: ' + JSON.stringify(logos));
    ok(logos['Login Three'] === 'http://h.example/sports/c.png' && logos['Login Five'] === 'http://h.example/e.png', what + ': other logos are kept');
    ok(logos['Login Four'] === '', what + ': only http, https and data logos');
    await j('/api/sources/' + id, { method: 'DELETE' });
  }
  // a provider without series: the other kinds still come
  const some = (await j('/api/sources', { method: 'POST', json: { name: 'Live only', link: 'http://127.0.0.1:9190/get.php?username=lo&password=p' } })).d.source.id;
  const favs = (fav) => j('/api/state', { method: 'PUT', json: { fav: { [some]: fav } } });
  r = await raw('/api/search?q=channel%201%20news', { key: KEY });
  ok(r.status === 200 && r.d.live[0]?.id === '100' && r.d.series.length === 0, 'one kind cannot be loaded: search gives the others: ' + r.status);
  await favs({ live: ['100'], series: ['500'] });
  r = await raw('/api/favorites', { key: KEY });
  ok(r.status === 200 && ids(r.d.live) === '100' && r.d.series.length === 0 && r.d.movie.length === 0, 'and so do the favourites: ' + r.status);
  await favs({ series: ['500'] });
  r = await raw('/api/favorites', { key: KEY });
  ok(r.status === 502 && r.d.error === 'The list could not be loaded. Look on the PC.', 'no kind that was asked for can be loaded: an error: ' + r.status);
  const aFilm = { type: 'movie', id: 1000, n: 'Movie A0 (1990)', l: '', x: 'mp4', pos: 75, dur: 600 };
  const aShow = { type: 'series', id: 500, n: 'Series 1', l: '', pos: 30, dur: 200, ep: { i: 9001, x: 'mp4', t: 'Pilot 1', season: 1, num: 1 } };
  const watched = (recents, locked = []) => j('/api/state', { method: 'PUT', json: { recents: { [some]: recents }, locked: { [some]: locked } } });
  await watched([aShow, aFilm]);
  r = await raw('/api/recent', { key: KEY });
  ok(r.status === 200 && ids(r.d.items) === '1000', 'continue watching: without the series, whose list cannot be loaded: ' + r.status);
  await pin({ action: 'set', pin: '1234' });
  await watched([aShow, aFilm], ['movie:1', 'series:1']);
  r = await raw('/api/recent', { key: KEY });
  ok(r.status === 200 && r.d.items.length === 0 && !/Movie A0|Series 1/.test(r.text), 'and nothing locked slips through: ' + r.status + ' ' + r.text);
  await pin({ action: 'clear', pin: '1234' });
  await watched([aShow]);
  r = await raw('/api/recent', { key: KEY });
  ok(r.status === 502 && r.d.error === 'The list could not be loaded. Look on the PC.', 'continue watching: an error when no list it needs can be loaded: ' + r.status);
  await watched([]);
  r = await raw('/api/recent', { key: KEY });
  ok(r.status === 200 && r.d.items.length === 0, 'nothing watched: no list is needed, no error: ' + r.status);
  await j('/api/sources/' + some, { method: 'DELETE' });
  await state(['live:3', 'series:1']);
  // a list that cannot be loaded: the phone gets words of ours, not the error's, which can name an address or a folder
  const failed = 'The list could not be loaded. Look on the PC.';
  const once = (await j('/api/sources', { method: 'POST', json: { name: 'Once', link: 'http://127.0.0.1:9190/once.m3u' } })).d.source.id;
  await j(`/api/sources/${once}/refresh`, { method: 'POST' });
  r = await raw('/api/search?q=once', { key: KEY });
  ok(r.status === 502 && r.d.error === failed, `the provider's 401 does not read as "scan the code again": ${r.status} ${r.d.error}`);
  const gone = (await (await fetch(B + '/api/sources/file?name=gone.m3u', { method: 'POST', headers: { 'x-token': T }, body: list })).json()).source.id;
  await j(`/api/sources/${gone}/refresh`, { method: 'POST' });
  fs.unlinkSync(path.join(dir, 'lists', gone + '.m3u'));
  r = await raw('/api/search?q=one', { key: KEY });
  ok(r.status === 502 && r.d.error === failed && !r.text.includes(gone), `a folder on the PC is not named: ${r.status} ${r.d.error}`);
  await j('/api/sources/' + gone, { method: 'DELETE' });
  await j('/api/active', { method: 'POST', json: { id: src } });

  // 4. play and control
  const tvLog = async () => (await (await fetch('http://127.0.0.1:9197/log')).json());
  const sent = async () => (await tvLog()).filter((l) => l.act === 'SetAVTransportURI');
  const seeks = async () => (await tvLog()).filter((l) => l.act === 'Seek');
  const wait = () => new Promise((done) => setTimeout(done, 3200));
  const tvSays = (s) => fetch('http://127.0.0.1:9197/tv?state=' + s);
  // only ever the mock TV, known by its model: a real TV may be on this network
  const mock = (await j('/api/cast/devices?manual=127.0.0.1')).d.devices.find((d) => d.model === 'UE55-MOCK');
  const tv = (await get('/api/tvs')).tvs.find((d) => d.id === mock.id);
  ok(tv && Object.keys(tv).sort().join() === 'id,name', 'TVs: id and name only');
  const post = (p, o) => raw(p, { key: KEY, method: 'POST', body: JSON.stringify({ tv: tv.id, ...o }) });
  const play = (o) => post('/api/play', { playlist: src, ...o });
  const control = (action) => post('/api/control', { action });
  const again = () => post('/api/play', { again: true });
  const now = () => get('/api/now?tv=' + tv.id);
  const mine = async () => (await j('/api/cast/now')).d.casts[0];
  ok((await control('pause')).status === 409, 'nothing of ours on the TV: nothing to control');

  r = await play({ type: 'live', id: '100' });
  let last = (await sent()).pop();
  ok(r.status === 200 && JSON.stringify(r.d) === '{"ok":true}' && last.didl.includes('Channel 1 News') && !last.uri.includes('9190'), 'a channel goes to the TV');
  let n = await now();
  ok(n.state === 'playing' && n.title === 'Channel 1 News' && n.live === true && n.again === true, 'now: ' + JSON.stringify(n));
  let m = await mine();
  ok(m.phone === true && m.recent === null, 'the PC is told the phone did it');
  ok((await control('pause')).status === 200 && (await now()).state === 'paused', 'pause');
  ok((await control('resume')).status === 200 && (await now()).state === 'playing', 'resume');
  ok((await control('stop')).status === 200 && (await now()).state === 'none', 'stop');

  let before = (await seeks()).length;
  await play({ type: 'movie', id: '1000' }); await wait();
  m = await mine();
  ok((await seeks()).pop()?.target === '00:01:15' && m.recent.type === 'movie' && m.recent.id === 1000 && m.recent.pos === 75, 'a film carries on where it was: ' + JSON.stringify(m.recent));
  before = (await seeks()).length;
  await play({ type: 'movie', id: '1000', startOver: true }); await wait();
  ok((await seeks()).length === before && (await mine()).recent.pos === 0, 'start over');
  // a seek that is still to be sent belongs to one cast: not to what takes its place, and not after a stop
  const film = await play({ type: 'movie', id: '1000' }), instead = await play({ type: 'live', id: '100' });
  await wait();
  ok(film.status === 200 && instead.status === 200 && (await seeks()).length === before, 'a film replaced at once: its saved place is not sent after');
  const reel = await play({ type: 'movie', id: '1000' }), halted = await control('stop');
  await wait();
  ok(reel.status === 200 && halted.status === 200 && (await seeks()).length === before, 'a film stopped at once: no seek after the stop');
  // the phone goes away (tab closed, Wi-Fi lost) while the TV is still answering: the command is carried out all the same
  const pause = (ms) => new Promise((done) => setTimeout(done, ms));
  const hangUp = async (p, o) => {
    const gone = http.request({ host: '127.0.0.1', port: RP, path: p, method: 'POST', agent: false, headers: { 'x-key': KEY } });
    gone.on('error', () => {});
    gone.end(JSON.stringify({ tv: tv.id, ...o }));
    await pause(600);
    gone.destroy();
  };
  const slow = (act) => fetch('http://127.0.0.1:9197/tv?slow=' + act);
  before = (await seeks()).length;
  await slow('Play');
  await hangUp('/api/play', { playlist: src, type: 'movie', id: '1000' });
  await pause(5000);
  ok((await seeks()).length === before + 1 && (await seeks()).pop().target === '00:01:15' && (await mine())?.id === '1000', 'the phone leaves during Play: the film still goes to its saved place');
  await slow('Stop');
  await hangUp('/api/control', { action: 'stop' });
  await pause(2000);
  ok((await mine()) === undefined, 'the phone leaves during Stop: the cast is ended');
  await play({ type: 'series', id: '500', episode: '9001' });
  m = await mine();
  ok(m.title === 'Pilot 1' && m.id === '9001' && m.recent.type === 'series' && m.recent.id === 500 && m.recent.n === 'Series 1' && m.recent.ep.i === 9001 && m.recent.ep.num === 1 && m.recent.pos === 30, 'an episode, with its place in the series');
  await play({ type: 'series', id: '500', episode: '9002' });
  m = await mine();
  ok(m.title === 'Pilot 2' && m.recent.ep.season === 1 && m.recent.ep.num === 2 && m.recent.pos === 0, 'the saved place is one episode\'s only: ' + JSON.stringify(m.recent));

  await pin({ action: 'set', pin: '1234' });
  await state(['live:3']);
  let count = (await sent()).length;
  ok((await play({ type: 'live', id: '102' })).status === 404 && (await sent()).length === count, 'a locked channel cannot be played');
  r = await play({ type: 'live', id: '100', playlist: 'other' });
  ok(r.status === 409 && (await sent()).length === count, 'the playlist changed: refused');
  ok((await play({ type: 'series', id: '500', episode: '1' })).status === 404 && (await sent()).length === count, 'an episode that is not of that series');

  await play({ type: 'live', id: '100' });
  await tvSays('PLAYING'); await j('/api/cast/status?device=' + tv.id);
  await tvSays('STOPPED'); await j('/api/cast/status?device=' + tv.id); await j('/api/cast/status?device=' + tv.id);
  ok((await now()).state === 'ended', 'the TV stopped by itself');
  ok((await control('stop')).status === 409, 'what the TV has ended is not ours to stop');
  count = (await sent()).length;
  ok((await again()).status === 200 && (await sent()).length === count + 1, 'play again');
  ok((await get('/api/tvs?manual=10.255.255.1')).tvs.length >= 1, 'an address from the phone is ignored');
  await control('stop');
  r = await again();
  ok(r.status === 409 && r.d.error === 'Nothing from My TV is playing on that TV.', 'nothing on the TV: nothing to play again');

  // what the phone asks does not count towards the TV having stopped twice; what the PC's page asks does
  const status = async () => (await j('/api/cast/status?device=' + tv.id)).d.state;
  await play({ type: 'live', id: '100' });
  await tvSays('PLAYING'); await now();
  await tvSays('STOPPED'); await now(); await now(); await now();
  const first = await status(), second = await status();
  ok(first !== 'ended' && second === 'ended', `the phone asking does not count as "stopped": ${first}, ${second}`);

  // play again: from where the TV was, or from the start when that was the end
  await play({ type: 'movie', id: '1000', startOver: true });
  await tvSays('PLAYING&rel=0:12:05&dur=0:45:00');
  n = await now();
  ok(n.live === false && n.position === 725 && n.duration === 2700, 'now: a film, its place and length: ' + JSON.stringify(n));
  await again(); await wait();
  ok((await seeks()).pop()?.target === '00:12:05', 'play again: from where the TV was');
  await play({ type: 'movie', id: '1000', startOver: true });
  await tvSays('PLAYING&rel=0:44:45&dur=0:45:00'); await now();
  before = (await seeks()).length;
  await again(); await wait();
  ok((await seeks()).length === before && (await mine()).recent.pos === 0, 'play again: from the start when it was at the end');
  await tvSays('PLAYING&rel=0:00:00&dur=0:00:00');

  // play again obeys the locks and the playlist of now, not those of when it was cast
  await play({ type: 'live', id: '101' });
  await state(['live:2', 'live:3']);
  const masked = (n) => n.title === 'Playing from the PC' && n.again === false;
  ok(masked(await now()), 'locked while it is on the TV: not named any more');
  count = (await sent()).length;
  ok((await again()).status === 404 && (await sent()).length === count, 'what has been locked since cannot be played again');
  await state(['live:3']);
  const added = async (name, link) => (await j('/api/sources', { method: 'POST', json: { name, link } })).d.source.id;
  const other = await added('Other', 'http://127.0.0.1:9190/accents.m3u');
  r = await again();
  ok((await now()).again === false && r.status === 409 && r.d.error === 'The playlist changed on the PC.' && (await sent()).length === count, 'another playlist on the PC: no playing again');
  await j('/api/sources/' + other, { method: 'DELETE' });

  // what is locked with the PIN is not named to the phone, however it got onto the TV; Pause and Stop still work
  const fromPc = (o) => j('/api/cast/play', { method: 'POST', json: { device: tv.id, src, ...o } });
  await fromPc({ type: 'live', id: 100, title: 'Channel 1 News' });
  n = await now();
  ok(n.title === 'Channel 1 News' && n.again === true, 'from the PC and not locked: named');
  await fromPc({ type: 'live', id: 102, title: 'Channel 3 Kids' });
  n = await now();
  ok(masked(n) && n.state === 'playing' && n.live === true, 'a locked channel cast from the PC is not named: ' + JSON.stringify(n));
  ok((await control('pause')).status === 200 && (await now()).state === 'paused', 'but it can be paused');
  const elsewhere = await added('Elsewhere', 'http://127.0.0.1:9190/accents.m3u');
  ok(masked(await now()), 'the locks of the playlist it was cast from count, not those of the active one');
  await j('/api/sources/' + elsewhere, { method: 'DELETE' });
  await state(['series:1']);
  await fromPc({ type: 'series', id: '9001', series: 500, ext: 'mp4', title: 'Pilot 1' });
  await tvSays('PLAYING&rel=0:01:05&dur=0:20:00');
  n = await now();
  ok(masked(n) && n.state === 'playing' && n.live === false && n.position === 65 && n.duration === 1200, 'nor an episode of a locked series; its place and length are given: ' + JSON.stringify(n));
  ok((await control('stop')).status === 200 && (await now()).state === 'none', 'and it can be stopped');
  await tvSays('STOPPED&rel=0:00:00&dur=0:00:00');
  // where the category cannot be told and something of that kind is locked, there is no name either
  await fromPc({ type: 'series', id: '9001', ext: 'mp4', title: 'Pilot 1' }); // the PC did not say which series
  ok(masked(await now()), 'an episode of an unknown series is not named while a series category is locked');
  await state(['live:3']);
  ok((await now()).title === 'Pilot 1', 'with no series category locked it is');
  await j(`/api/sources/${src}/refresh`, { method: 'POST' }); // drops the lists
  await fromPc({ type: 'live', id: 100, title: 'Channel 1 News' });
  ok(masked(await now()), 'no list here and a channel category locked: not named, and the list is not fetched for it');

  ok((await post('/api/control', { tv: 'nope', action: 'stop' })).status === 404 && (await raw('/api/now?tv=nope', { key: KEY })).status === 404, 'a TV that is not in the list');

  // errors: the TV's own words are passed on; an address, a folder or the provider's 401 are not
  const undone = 'That did not work. Look on the PC.';
  const failing = (await (await fetch(B + '/api/sources/file?name=failing.m3u', { method: 'POST', headers: { 'x-token': T }, body: list.replace('One', 'Fail Channel') })).json()).source.id;
  r = await play({ playlist: failing, type: 'live', id: '0' });
  ok(r.status === 502 && r.d.error === 'Mock failure', `the TV refuses, in its own words: ${r.status} ${r.d.error}`);
  await j(`/api/sources/${failing}/refresh`, { method: 'POST' });
  fs.unlinkSync(path.join(dir, 'lists', failing + '.m3u'));
  r = await play({ playlist: failing, type: 'live', id: '0' });
  ok(r.status === 502 && r.d.error === undone && !r.text.includes(failing), `playing names no folder on the PC: ${r.status} ${r.d.error}`);
  await j('/api/sources/' + failing, { method: 'DELETE' });
  await j('/api/active', { method: 'POST', json: { id: once } }); // the list from section 3, which now answers 401
  r = await play({ playlist: once, type: 'live', id: '0' });
  ok(r.status === 502 && r.d.error === undone, `playing: the provider's 401 is not passed on: ${r.status} ${r.d.error}`);
  await j('/api/sources/' + once, { method: 'DELETE' });
  await j('/api/active', { method: 'POST', json: { id: src } });

  // 5. the page
  const page = (await raw('/')).text;
  ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(page), 'the page never builds HTML out of text');
  ok(!/<(script|link|img)[^>]+(src|href)=["']https?:/i.test(page), 'the page loads nothing from outside');
  for (const p of ['hello', 'tvs', 'now', 'favorites', 'recent', 'search', 'series', 'play', 'control']) ok(page.includes('/api/' + p), 'the page uses /api/' + p);

  ok(!/9190|username|password|secret|\/u\/p\/|someuser|letmein9|mylogin/i.test(seen.join('')), 'no answer held a provider address or login');
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED'); process.exit(fails ? 1 : 0);
})().catch((e) => { console.error('CRASH', e); process.exit(2); });
