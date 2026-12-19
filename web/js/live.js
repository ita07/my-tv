// Live TV: categories, channel list with now-playing, player and programme panel.
import { h, icon, clear, hm, dayLabel, debounce, norm, toast } from './ui.js';
import * as api from './api.js';
import * as epg from './epg.js';
import { S, save, isFav, toggleFav, favIds, hidden, isLockedCat, setCatLock, on } from './state.js';
import { Player } from './player.js';
import { dock, takeDocked, shouldDock } from './dock.js';
import { VList } from './vlist.js';
import { logo, askPin, toggleRecord, isRecording, errorState, loadingState, emptyState } from './common.js';

export async function mount(root, ctx, params = {}) {
  const src = S.active;
  clear(root).append(loadingState('Loading channels…'));
  let data;
  try { data = await api.catalog(src, 'live'); } catch (e) { clear(root).append(errorState(e, () => ctx.go('live'))); return { destroy() {} }; }
  if (!data.items.length) { clear(root).append(emptyState('No channels', 'This playlist has no live channels.')); return { destroy() {} }; }
  if (data.stale) toast('Showing the saved list: ' + data.stale, 'error');

  for (const it of data.items) it._n = norm(it.n);
  const last = S.user.lastLive[src] || {};
  let cat = params.cat || last.cat || 'all';
  let query = '';
  let list = [];
  let current = null;
  let cursorIdx = -1;
  const offs = [];

  // ---- player
  const callbacks = {
    onFav: () => current && fav(current),
    onRecord: async () => { if (current) player.setRecording(await toggleRecord(current)); },
  };
  const docked = takeDocked(src); // a channel kept playing in the mini player while you were elsewhere
  const player = docked || new Player(callbacks);
  if (docked) Object.assign(player.opts, callbacks);
  const infoBox = h('div.live-info');
  const stage = h('section.stage', player.el, infoBox);

  // ---- categories
  const catBox = h('nav.cats', { 'aria-label': 'Categories' });
  const catSelect = h('select.cat-select', { 'aria-label': 'Category', onchange: (e) => pickCat(e.target.value) });
  function catEntries() {
    const out = [{ id: 'all', n: 'All channels', c: data.items.filter((i) => !hidden('live', i.c)).length }];
    out.push({ id: 'fav', n: 'Favorites', c: favIds('live').length, ic: 'heart' });
    const counts = new Map();
    for (const it of data.items) counts.set(it.c, (counts.get(it.c) || 0) + 1);
    for (const c of data.cats) if (counts.get(c.id)) out.push({ id: c.id, n: c.n, c: counts.get(c.id), real: true });
    return out;
  }
  let favOpt = null, favCount = null; // the Favorites entry, kept so a favorite only has to change its number
  function renderCats() {
    clear(catBox);
    clear(catSelect);
    for (const c of catEntries()) {
      const locked = c.real && isLockedCat('live', c.id);
      const opt = h('option', { value: c.id, selected: c.id === cat }, `${locked && hidden('live', c.id) ? '🔒 ' : ''}${c.n} (${c.c})`);
      const cnt = h('span.cat-count', locked && hidden('live', c.id) ? icon('lock', 13) : c.c);
      if (c.id === 'fav') { favOpt = opt; favCount = cnt; }
      catSelect.append(opt);
      catBox.append(h('div.cat', { class: c.id === cat ? 'on' : '' },
        h('button.cat-main', { type: 'button', 'aria-current': c.id === cat ? 'true' : null, onclick: () => pickCat(c.id) },
          c.ic ? icon(c.ic, 15) : null, h('span.cat-name', c.n), cnt),
        c.real ? h('button.cat-lock', { type: 'button', title: locked ? 'Remove parental lock' : 'Lock with PIN', 'aria-label': (locked ? 'Unlock ' : 'Lock ') + c.n, onclick: () => lockCat(c) }, icon(locked ? 'lock' : 'unlock', 14)) : null));
    }
  }
  function updateFavCount() {
    const n = favIds('live').length;
    if (favCount) favCount.textContent = n || ''; // blank at zero, like a freshly drawn list
    if (favOpt) favOpt.textContent = `Favorites (${n})`;
  }
  async function pickCat(id) {
    const c = catEntries().find((x) => x.id === id);
    if (c && c.real && hidden('live', id)) { if (!(await askPin('This category is locked.'))) return renderCats(); }
    cat = id;
    S.user.lastLive[src] = { ...(S.user.lastLive[src] || {}), cat };
    save();
    renderCats();
    applyFilter();
  }
  async function lockCat(c) {
    if (!S.pinSet) { toast('Set a PIN first: Settings > Parental control'); ctx.go('settings'); return; }
    if (isLockedCat('live', c.id)) { if (!(await askPin('Enter your PIN to remove the lock.'))) return; setCatLock('live', c.id, false); toast('Lock removed from ' + c.n); } else { setCatLock('live', c.id, true); toast(c.n + ' is now locked'); if (cat === c.id) cat = 'all'; }
    renderCats(); applyFilter();
  }

  // ---- channel list
  const search = h('input.search', { type: 'search', placeholder: 'Search channels  ( / )', 'aria-label': 'Search channels', oninput: debounce((e) => { query = norm(e.target.value.trim()); applyFilter(); }, 160) });
  const count = h('span.muted.small');
  const none = h('div.empty.inline', { hidden: true });
  const vl = new VList({
    rowH: 58, label: 'Channels',
    render: (it, i, cur) => row(it, i, cur),
    onRange: debounce((rows) => { epg.load(src, rows.map((r) => r.e || r.n)); }, 250),
  });
  offs.push(epg.onUpdate(debounce(() => { vl.refresh(); renderInfo(); }, 200)));

  function row(it, i, cur) {
    const nn = epg.nowNext(src, it.e || it.n);
    const on = current && current.i === it.i;
    return h('div.row.ch', { role: 'option', 'aria-selected': on, class: (on ? 'playing ' : '') + (cur ? 'cursor' : ''), onclick: () => { vl.setCursor(i); playItem(it); } },
      logo(it.l, it.n),
      h('div.ch-main',
        h('div.ch-name', it.n),
        nn && nn.now ? h('div.ch-sub', h('span.ch-now', nn.now[2] || 'On air')) : h('div.ch-sub.muted', data.catName.get(it.c) || ''),
        nn && nn.now ? h('div.bar', h('i', { style: { width: epg.progress(nn.now) * 100 + '%' } })) : null),
      h('button.row-fav', { type: 'button', class: isFav('live', it.i) ? 'on' : '', 'aria-label': 'Toggle favorite', onclick: (e) => { e.stopPropagation(); fav(it); } }, icon('heart', 16)));
  }

  function applyFilter() {
    const fav = new Set(favIds('live'));
    list = data.items.filter((it) => !hidden('live', it.c)
      && (cat === 'all' || (cat === 'fav' ? fav.has(String(it.i)) : it.c === cat))
      && (!query || it._n.includes(query)));
    count.textContent = list.length.toLocaleString() + ' channels';
    vl.setItems(list);
    none.hidden = list.length > 0;
    none.textContent = cat === 'fav' && !query ? 'No favorite channels yet. Tap the heart on a channel.' : 'No channels match.';
    const idx = current ? list.findIndex((x) => x.i === current.i) : -1;
    if (idx >= 0) { vl.cursor = idx; vl.scrollTo(idx, true); }
  }

  function fav(it) {
    const on = toggleFav('live', it.i);
    if (current && current.i === it.i) player.setFav(on);
    // The Favorites count is updated by the 'fav' event. Only this row's heart changes; redrawing the whole list and
    // all categories on every favorite made fast clicking lag on big playlists.
    if (cat === 'fav') applyFilter();
    else { const row = vl.rows.get(list.indexOf(it)); const heart = row && row.querySelector('.row-fav'); if (heart) heart.classList.toggle('on', on); }
    toast(on ? 'Added to favorites' : 'Removed from favorites');
  }

  // ---- playback
  function playItem(it) {
    current = it;
    S.user.lastLive[src] = { cat, id: it.i };
    save();
    player.play({ kind: 'live', src, type: 'live', id: it.i, title: it.n, subtitle: data.catName.get(it.c) || '', fav: isFav('live', it.i) });
    player.setRecording(isRecording(src + ':' + it.i));
    vl.refresh();
    renderInfo(true);
    epg.load(src, [it.e || it.n], { withDesc: true }).then((ok) => ok && renderInfo());
  }

  function renderInfo() {
    clear(infoBox);
    if (!current) { infoBox.append(h('div.info-hint', icon('tv', 22), h('div', h('strong', 'Pick a channel'), h('p.muted', 'Use the list, or press / to search. Arrow keys move, Enter plays, F adds a favorite.')))); return; }
    const id = current.e || current.n;
    const all = epg.programmes(src, id);
    infoBox.append(h('div.info-head', logo(current.l, current.n, 'sm'), h('div', h('h2', current.n), h('p.muted.small', data.catName.get(current.c) || ''))));
    if (!all || !all.length) {
      const st = epg.info.state;
      infoBox.append(h('p.muted', st === 'loading' ? 'Loading the programme guide…' : st === 'none' ? 'This playlist has no programme guide. Add a guide link in Settings > Playlists.' : st === 'error' ? 'The programme guide is not available right now' + (/HTTP 5\d\d/.test(epg.info.error || '') ? ' because your provider\u2019s guide server is not responding.' : '.') + ' Playback is not affected.' : 'No programme information for this channel.'));
      return;
    }
    const t = Date.now();
    const upcoming = all.filter((p) => p[1] > t).slice(0, 8);
    const [now, ...later] = upcoming;
    if (now && now[0] <= t) {
      infoBox.append(h('div.now', h('div.now-top', h('span.badge', 'On now'), h('span.muted.small', `${hm(now[0])} – ${hm(now[1])}`)), h('h3', now[2]), h('div.bar.lg', h('i', { style: { width: epg.progress(now) * 100 + '%' } })), now[3] ? h('p.desc', now[3]) : null));
    } else later.unshift(now);
    if (later.length) infoBox.append(h('h4', 'Later'), h('ul.later', later.filter(Boolean).map((p) => h('li', h('span.t', (dayLabel(p[0]) !== 'Today' ? dayLabel(p[0]) + ' ' : '') + hm(p[0])), h('span', p[2] || ''), p[3] ? h('span.d', p[3]) : null))));
  }

  // ---- keyboard
  const step = (d) => {
    if (!list.length) return;
    const idx = current ? list.findIndex((x) => x.i === current.i) : -1;
    const n = Math.max(0, Math.min(list.length - 1, (idx < 0 ? 0 : idx + d)));
    vl.setCursor(n); playItem(list[n]);
  };
  vl.el.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); vl.setCursor(vl.cursor < 0 ? 0 : vl.cursor + 1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); vl.setCursor(vl.cursor < 0 ? 0 : vl.cursor - 1); }
    else if (e.key === 'Enter' && list[vl.cursor]) { e.preventDefault(); playItem(list[vl.cursor]); }
    else if ((e.key === 'f' || e.key === 'F') && list[vl.cursor]) { e.preventDefault(); fav(list[vl.cursor]); }
  });
  const onKey = (e) => {
    if (/input|textarea|select/i.test(e.target.tagName)) return;
    if (e.key === 'PageDown') { e.preventDefault(); step(1); }
    if (e.key === 'PageUp') { e.preventDefault(); step(-1); }
  };
  document.addEventListener('keydown', onKey);
  offs.push(() => document.removeEventListener('keydown', onKey));
  offs.push(on('fav', updateFavCount));
  offs.push(on('lock', () => { renderCats(); applyFilter(); }));

  clear(root).append(h('div.live',
    h('aside.pane.cats-pane', h('div.pane-head', h('h2', 'Channels')), catBox),
    h('section.pane.list-pane', h('div.pane-head', search, catSelect, count), vl.el, none),
    stage));
  renderCats();
  applyFilter();
  renderInfo();
  ctx.focusSearch = () => search.focus();

  if (params.play) { const it = data.byId.get(String(params.play)); if (it) { cat = 'all'; renderCats(); applyFilter(); const i = list.findIndex((x) => x.i === it.i); vl.setCursor(i); vl.scrollTo(i, true); playItem(it); } }
  else if (last.id && data.byId.get(String(last.id))) { current = null; const i = list.findIndex((x) => String(x.i) === String(last.id)); if (i >= 0) { vl.cursor = i; vl.scrollTo(i, true); } }

  if (docked && !params.play && player.media) { // picked up where the mini player left off
    current = data.byId.get(String(player.media.id)) || null;
    if (current) {
      const i = list.findIndex((x) => x.i === current.i);
      if (i >= 0) { vl.cursor = i; vl.scrollTo(i, true); }
      player.setFav(isFav('live', current.i));
      player.setRecording(isRecording(src + ':' + current.i));
      vl.refresh();
      renderInfo(true);
      epg.load(src, [current.e || current.n], { withDesc: true }).then((ok) => ok && renderInfo());
    }
  }

  const tick = setInterval(() => { if (current) renderInfo(); vl.refresh(); }, 30000);
  return {
    player,
    destroy() { clearInterval(tick); offs.forEach((f) => f()); vl.destroy(); if (shouldDock(player)) dock(player, src); else player.destroy(); ctx.focusSearch = null; },
  };
}
