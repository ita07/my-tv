// Regenerates THIRD-PARTY-NOTICES.md from the real dependency tree of the app (cargo tree).
// usage (from the repository root): node tauri/scripts/gen-notices.js
const { execFileSync } = require('child_process');
const fs = require('fs'), path = require('path');
const root = path.resolve(__dirname, '..', '..');
const tree = execFileSync('cargo', ['tree', '-p', 'my-tv', '--target', 'x86_64-pc-windows-msvc', '-e', 'normal,build', '--prefix', 'none', '--format', '{p}|{l}|{r}'], { cwd: path.join(root, 'tauri'), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const rows = new Map();
for (const line of tree.split(/\r?\n/)) {
  const m = /^(\S+) v(\S+?)(?: \([^)]*\))?\|([^|]*)\|(.*?)(?: \(\*\))?$/.exec(line.trim());
  if (!m) continue;
  const [, name, ver, lic, repo] = m;
  if (name === 'my-tv' || name === 'my-tv-core' || name === 'my-tv-server') continue;
  rows.set(name + '@' + ver, { name, ver, lic: lic || 'see crate', repo: repo.trim() });
}
const list = [...rows.values()].sort((a, b) => a.name.localeCompare(b.name) || a.ver.localeCompare(b.ver));
const kinds = new Map();
for (const r of list) kinds.set(r.lic, (kinds.get(r.lic) || 0) + 1);

let md = `# Third-party notices

My TV itself is released under the MIT License (see \`LICENSE\`). It includes and builds on the following
third-party software. Their licenses apply to them, not to My TV.

## JavaScript libraries shipped inside the app (\`web/vendor/\`)

| Library | Version | License | Project |
| --- | --- | --- | --- |
| hls.js | 1.7.4 | Apache-2.0 | https://github.com/video-dev/hls.js |
| mpegts.js | as bundled in \`web/vendor/mpegts.js\` | Apache-2.0 | https://github.com/xqq/mpegts.js |

Apache License 2.0: full text in \`web/vendor/LICENSE-Apache-2.0.txt\`.

mpegts.js is a descendant of flv.js (Bilibili, Apache-2.0); its own license notice ships inside the minified file.

## Other components

- **Tauri** (MIT OR Apache-2.0) and its plugins single-instance, autostart, window-state, opener and dialog: https://tauri.app
- **WebView2** (Microsoft Edge WebView2 Runtime) renders the window. It is installed from Microsoft by the installer when it is missing and is not part of My TV.
- **cloudflared** (Apache-2.0, Cloudflare) is **not** included. If you install it yourself, My TV can use it to make a share link reachable from the internet.

## Rust crates

The Windows app is built from the crates below (generated from \`cargo tree\`; regenerate with
\`node tauri/scripts/gen-notices.js\`). Every one is used under the license shown; where several are listed
(\`A OR B\`) any one of them applies. The full license text of each crate is in its published source package.

A few crates are under the Mozilla Public License 2.0 (a file-level license): ${list.filter((r) => /(^|[^-\\w])MPL-2\.0/.test(r.lic)).map((r) => r.name).join(', ')}. They are used unmodified, and
their source code is available at the links in the table. \`webpki-roots\` (CDLA-Permissive-2.0) provides the certificate list used to check HTTPS providers.

Licenses in use: ${[...kinds.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} (${n})`).join('; ')}

| Crate | Version | License | Source |
| --- | --- | --- | --- |
`;
for (const r of list) md += `| ${r.name} | ${r.ver} | ${r.lic.replace(/\|/g, '/')} | ${r.repo || ''} |\n`;
fs.writeFileSync(path.join(root, 'THIRD-PARTY-NOTICES.md'), md);
console.log('wrote THIRD-PARTY-NOTICES.md with', list.length, 'crates;', kinds.size, 'license expressions');
