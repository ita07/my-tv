// Stand-in for cloudflared: prints a trycloudflare URL like the real one does, then stays alive.
const fs = require('fs');
fs.writeFileSync(__dirname + '/fake-cloudflared.args.txt', process.argv.slice(2).join(' '));
setTimeout(() => {
  console.error('2026-12-12T10:00:00Z INF Requesting new quick Tunnel on trycloudflare.com...');
  console.error('2026-12-12T10:00:01Z INF +--------------------------------------------------------------------------------------------+');
  console.error('2026-12-12T10:00:01Z INF |  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):  |');
  console.error('2026-12-12T10:00:01Z INF |  https://fake-words-example.trycloudflare.com                                              |');
}, 400);
setInterval(() => {}, 1e6);
