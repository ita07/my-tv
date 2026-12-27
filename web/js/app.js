// App shell: navigation, playlist switcher and global shortcuts.
import { h, icon, clear, $, toast } from './ui.js';
import * as api from './api.js';
import * as epg from './epg.js';
import { S, loadAll, prefs, on, setUnlocked } from './state.js';
import { applySubSize } from './player.js';
import { closeWatch, isWatching } from './watch.js';
import { addSourceDialog } from './settings.js';
import { chip as shareChip, startChip } from './share.js';
import { setNavigator } from './dock.js';
import { tvChips, startTvRemote } from './tvremote.js';

const VIEWS = {
  live: ['Live TV', 'tv', () => import('./live.js')],
  guide: ['Guide', 'guide', () => import('./guide.js')],
  movies: ['Movies', 'film', () => import('./library.js'), { type: 'movie' }],
  series: ['Series', 'series', () => import('./library.js'), { type: 'series' }],
  favorites: ['Favorites', 'heart', () => import('./favorites.js')],
  multiview: ['Multiview', 'grid', () => import('./multiview.js')],
  recordings: ['Recordings', 'rec', () => import('./recordings.js')],
  sharing: ['Sharing', 'share', () => import('./sharing.js')],
  settings: ['Settings', 'settings', () => import('./settings.js')],
};
const NEEDS_SOURCE = new Set(['live', 'guide', 'movies', 'series', 'favorites', 'multiview']);

const ctx = { go, reload, focusSearch: null, refresh: null };
let current = null, currentName = null, token = 0;

const rail = h('nav#rail', { 'aria-label': 'Main' });
const top = h('header#top');
const view = h('main#view', { tabindex: -1 });

function buildRail() {
  clear(rail).append(
    h('div.brand', icon('tv', 22), h('span', 'My TV')),
    ...Object.entries(VIEWS).map(([k, [label, ic]]) => h('button.nav', { type: 'button', 'data-view': k, 'aria-current': k === currentName ? 'page' : null, class: k === currentName ? 'on' : '', onclick: () => go(k) }, icon(ic, 20), h('span', label))));
}

function buildTop() {
  clear(top);
  if (S.sources.length) {
    const sel = h('select#src-select', { 'aria-label': 'Playlist', onchange: async (e) => { await api.post('/api/active', { id: e.target.value }); S.active = e.target.value; epg.reset(); reload(); } },
      S.sources.map((s) => h('option', { value: s.id, selected: s.id === S.active }, s.name)));
    top.append(sel);
  }
  top.append(h('span.grow'), tvChips, shareChip);
  if (S.pinSet && S.unlocked) top.append(h('button.chip.on', { type: 'button', title: 'Hide locked categories again', onclick: () => { setUnlocked(false); toast('Locked categories hidden'); } }, icon('unlock', 15), 'Unlocked'));
}

export async function go(name, params = {}) {
  if (!VIEWS[name]) name = 'live';
  const my = ++token;
  if (isWatching()) closeWatch();
  if (current) { try { current.destroy(); } catch { /* ignore */ } current = null; }
  currentName = name;
  if (location.hash !== '#' + name) history.replaceState(null, '', '#' + name);
  buildRail();
  ctx.focusSearch = null; ctx.refresh = null;
  clear(view);
  if (!S.sources.length && NEEDS_SOURCE.has(name)) return welcome();
  if (S.sources.length && !S.active) S.active = S.sources[0].id;
  const [, , loader, extra] = VIEWS[name];
  try {
    const mod = await loader();
    if (my !== token) return;
    const inst = await mod.mount(view, ctx, { ...(extra || {}), ...params });
    if (my !== token) { inst && inst.destroy && inst.destroy(); return; }
    current = inst;
  } catch (e) {
    console.error(e);
    clear(view).append(h('div.empty', icon('info', 28), h('h3', 'This page could not open'), h('p.muted', e.message)));
  }
}

function welcome() {
  clear(view).append(h('div.welcome',
    h('div.w-icon', icon('tv', 40)),
    h('h1', 'Welcome to My TV'),
    h('p.muted', 'Add your IPTV playlist to start watching live channels, movies and series. My TV does not come with any content.'),
    h('button.primary.lg', { type: 'button', onclick: () => addSourceDialog(reload, true) }, icon('plus', 18), h('span', 'Add a playlist')),
    h('p.small.muted', 'You can paste a provider link, enter a username and password, or open an M3U file.')));
}

export async function reload() {
  await loadAll();
  buildTop();
  go(currentName || prefs().startView);
}
ctx.reload = reload;

// ---- global keys
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const tag = e.target.tagName;
  if (e.key === '/' && !/INPUT|TEXTAREA|SELECT/.test(tag)) {
    if (ctx.focusSearch) { e.preventDefault(); ctx.focusSearch(); }
  } else if (e.key === 'Escape' && /INPUT/.test(tag) && e.target.type === 'search') {
    e.target.value = ''; e.target.dispatchEvent(new Event('input')); e.target.blur();
  } else if (/INPUT|TEXTAREA|SELECT/.test(tag)) return;
  else if (current && current.player && !isWatching()) {
    const p = current.player, v = p.video;
    if (e.key === ' ' || e.key === 'k') { e.preventDefault(); p.toggle(); }
    else if (e.key === 'm') p.setMuted(!v.muted);
    else if (e.key === 'a') p.cycleAspect();
    else if (e.key === 'f' && document.activeElement && !document.activeElement.closest('.vlist')) p.fullscreen();
  }
});

window.addEventListener('hashchange', () => { const n = location.hash.slice(1); if (n !== currentName && VIEWS[n]) go(n); });
on('lock', buildTop);
shareChip.onclick = () => go('sharing');
setNavigator((name, params) => go(name, params));
startChip();

(async function start() {
  try {
    await api.boot();
    await loadAll();
  } catch (e) {
    clear(document.body).append(h('div.empty', { style: { marginTop: '20vh' } }, icon('info', 28), h('h3', 'My TV cannot reach its server'), h('p.muted', 'Start My TV again, then reload this page. ' + e.message)));
    return;
  }
  applySubSize();
  clear(document.body).append(h('div#app', rail, h('div#col', top, view)));
  buildTop();
  const hash = location.hash.slice(1);
  go(VIEWS[hash] ? hash : prefs().startView);
  startTvRemote();
})();
