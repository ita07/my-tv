// Movies and Series: browse, sort, continue watching and the detail dialog.
import { h, icon, clear, modal, debounce, norm, toast, dur } from './ui.js';
import * as api from './api.js';
import { S, isFav, toggleFav, favIds, hidden, recents, removeRecent, on, prefs, setPref } from './state.js';
import { logo, askPin, errorState, loadingState, emptyState } from './common.js';
import { watch } from './watch.js';

const COL = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
const SORTS = {
  az: ['A to Z', (a, b) => COL.compare(a.n, b.n)],
  za: ['Z to A', (a, b) => COL.compare(b.n, a.n)],
  added_desc: ['Recently added', (a, b) => (b.a || 0) - (a.a || 0)],
  added_asc: ['Oldest added', (a, b) => (a.a || 0) - (b.a || 0)],
  rel_desc: ['Newest release', (a, b) => (b.y || 0) - (a.y || 0)],
  rel_asc: ['Oldest release', (a, b) => (a.y || 9999) - (b.y || 9999)],
  rate_desc: ['Highest rated', (a, b) => (b.r || 0) - (a.r || 0)],
  rate_asc: ['Lowest rated', (a, b) => (a.r || 0) - (b.r || 0)],
};

export function posterCard(type, it, data, ctx) {
  const card = h('div.card', { tabindex: 0, role: 'button', 'aria-label': it.n, onclick: () => openDetail(type, it, ctx), onkeydown: (e) => { if (e.key === 'Enter') openDetail(type, it, ctx); else if (e.key === 'f' || e.key === 'F') favBtn.click(); } },
    h('div.poster', logo(it.l, it.n, 'poster-img'),
      it.r ? h('span.rate', icon('star', 11), it.r.toFixed(1)) : null),
    h('div.card-title', it.n),
    h('div.card-sub.muted', [it.y || '', data && data.catName.get(it.c)].filter(Boolean).join(' · ')));
  const favBtn = h('button.card-fav', { type: 'button', class: isFav(type, it.i) ? 'on' : '', 'aria-label': 'Toggle favorite', onclick: (e) => { e.stopPropagation(); const on = toggleFav(type, it.i); favBtn.classList.toggle('on', on); toast(on ? 'Added to favorites' : 'Removed from favorites'); } }, icon('heart', 16));
  card.querySelector('.poster').append(favBtn);
  return card;
}

// ---- continue watching
export function resumeRecent(rec, ctx) {
  if (rec.type === 'movie') return watch({ type: 'movie', id: rec.id, ext: rec.x || 'mp4', title: rec.n, poster: rec.l, resume: rec.pos }, () => ctx.refresh && ctx.refresh());
  return api.get('/api/detail?' + api.q({ src: S.active, type: 'series', id: rec.id })).then((d) => {
    const queue = flatten(d, rec.id, rec.n);
    let index = queue.findIndex((e) => String(e.i) === String(rec.ep && rec.ep.i));
    if (index < 0) index = 0;
    watch({ type: 'series', seriesId: rec.id, seriesName: rec.n, poster: rec.l, resume: rec.pos, queue, index }, () => ctx.refresh && ctx.refresh());
  }).catch((e) => toast('Could not open the series: ' + e.message, 'error'));
}

function flatten(d, seriesId, name) {
  const q = [];
  for (const s of d.seasons || []) for (const e of s.eps) q.push({ ...e, season: s.n, seriesId, seriesName: name });
  return q;
}

export function continueRow(type, data, ctx) {
  const list = recents().filter((r) => r.type === type && data.byId.has(String(r.id)) && !hidden(type, data.byId.get(String(r.id)).c));
  if (!list.length) return null;
  return h('section.cw', h('h3', 'Continue watching'),
    h('div.cw-row', list.map((r) => {
      const pct = r.dur ? Math.min(100, (r.pos / r.dur) * 100) : 0;
      const sub = r.type === 'series' && r.ep ? `S${r.ep.season}·E${r.ep.num}` : r.dur ? `${dur(r.dur - r.pos)} left` : '';
      return h('div.cw-card', { tabindex: 0, role: 'button', 'aria-label': 'Resume ' + r.n, onclick: () => resumeRecent(r, ctx), onkeydown: (e) => { if (e.key === 'Enter') resumeRecent(r, ctx); } },
        h('div.cw-thumb', logo(r.l, r.n, 'poster-img'), h('div.cw-play', icon('play', 22)), pct ? h('div.bar.lg', h('i', { style: { width: pct + '%' } })) : null,
          h('button.cw-x', { type: 'button', 'aria-label': 'Remove from continue watching', onclick: (e) => { e.stopPropagation(); removeRecent(r.type, r.id); ctx.refresh(); } }, icon('x', 14))),
        h('div.card-title', r.n), h('div.card-sub.muted', sub));
    })));
}

// ---- detail dialog
export async function openDetail(type, it, ctx) {
  const src = S.active;
  const body = h('div.detail', loadingState());
  const m = modal({ title: '', body, wide: true });
  try {
    const d = await api.get('/api/detail?' + api.q({ src, type, id: it.i }));
    const rec = recents().find((r) => r.type === type && String(r.id) === String(it.i));
    const favBtn = h('button', { type: 'button', class: isFav(type, it.i) ? 'on' : '', onclick: () => { const on = toggleFav(type, it.i); favBtn.classList.toggle('on', on); } }, icon('heart', 18), h('span', 'Favorite'));
    const meta = [d.release ? String(d.release).slice(0, 4) : it.y, d.genre, d.duration, d.rating ? '★ ' + d.rating.toFixed(1) : ''].filter(Boolean);
    const info = h('div.d-info',
      h('h2', it.n),
      meta.length ? h('div.d-meta.muted', meta.join('  ·  ')) : null,
      d.plot ? h('p.d-plot', d.plot) : h('p.muted', 'No description from this provider.'),
      d.cast ? h('p.small', h('strong', 'Cast  '), h('span.muted', d.cast)) : null,
      d.director ? h('p.small', h('strong', 'Director  '), h('span.muted', d.director)) : null);
    const actions = h('div.d-actions');

    if (type === 'movie') {
      const go = (resume) => { m.close(); watch({ type: 'movie', id: it.i, ext: d.ext || it.x || 'mp4', title: it.n, poster: it.l, resume }, () => ctx.refresh && ctx.refresh()); };
      if (rec && rec.pos > 20) actions.append(h('button.primary', { type: 'button', onclick: () => go(rec.pos) }, icon('play', 18), h('span', `Resume at ${dur(rec.pos)}`)), h('button', { type: 'button', onclick: () => go(0) }, 'Start over'));
      else actions.append(h('button.primary', { type: 'button', onclick: () => go(0) }, icon('play', 18), h('span', 'Play')));
      actions.append(favBtn, linkBtn(type, it, d.ext));
    } else {
      actions.append(favBtn);
    }
    const poster = h('div.d-poster', logo(d.image || it.l, it.n, 'poster-img'));
    const kids = [h('button.icon-btn.d-close', { type: 'button', 'aria-label': 'Close', onclick: () => m.close() }, icon('x', 18)), poster, h('div.d-main', info, actions)];

    if (type === 'series') {
      const seasons = d.seasons || [];
      if (!seasons.length) kids.push(h('p.muted.d-wide', 'No episodes were found for this series.'));
      else {
        const queue = flatten(d, it.i, it.n);
        let sel = rec && rec.ep ? Math.max(0, seasons.findIndex((s) => s.n === rec.ep.season)) : 0;
        const tabs = h('div.tabs', { role: 'tablist' });
        const eps = h('div.eps');
        const renderEps = () => {
          clear(tabs).append(...seasons.map((s, i) => h('button.tab', { type: 'button', role: 'tab', 'aria-selected': i === sel, class: i === sel ? 'on' : '', onclick: () => { sel = i; renderEps(); } }, 'Season ' + s.n)));
          clear(eps).append(...seasons[sel].eps.map((e) => {
            const idx = queue.findIndex((x) => x.i === e.i && x.season === seasons[sel].n);
            const cur = rec && rec.ep && String(rec.ep.i) === String(e.i);
            return h('button.ep', { type: 'button', class: cur ? 'cur' : '', onclick: () => { m.close(); watch({ type: 'series', seriesId: it.i, seriesName: it.n, poster: it.l, resume: cur ? rec.pos : 0, queue, index: idx }, () => ctx.refresh && ctx.refresh()); } },
              h('span.ep-n', e.num || ''), h('span.ep-main', h('span.ep-t', e.t || 'Episode ' + e.num), e.p ? h('span.ep-p.muted', e.p) : null), h('span.ep-d.muted', cur && rec.pos > 20 ? `Resume ${dur(rec.pos)}` : e.d || ''), icon('play', 16));
          }));
        };
        renderEps();
        kids.push(h('div.d-wide', tabs, eps));
      }
    }
    clear(body).append(...kids);
  } catch (e) { clear(body).append(errorState(e)); }
}

function linkBtn(type, it, ext) {
  return h('button', { type: 'button', title: 'Copy the direct link, to open in VLC', onclick: async () => {
    try { const { url } = await api.get('/api/link?' + api.q({ src: S.active, type, id: it.i, ext })); await navigator.clipboard.writeText(url); toast('Link copied. Paste it into VLC.'); } catch (e) { toast(e.message, 'error'); }
  } }, icon('copy', 18), h('span', 'Copy link'));
}

// ---- browse view
export async function mount(root, ctx, { type }) {
  const src = S.active;
  const label = type === 'movie' ? 'movies' : 'series';
  clear(root).append(loadingState(`Loading ${label}…`));
  let data;
  try { data = await api.catalog(src, type); } catch (e) { clear(root).append(errorState(e, () => ctx.go(type === 'movie' ? 'movies' : 'series'))); return { destroy() {} }; }
  if (!data.items.length) { clear(root).append(emptyState(`No ${label}`, 'This playlist has no ' + label + '. Provider links (Xtream) usually include them.')); return { destroy() {} }; }
  for (const it of data.items) it._n = norm(it.n);

  let cat = 'all', query = '', favOnly = false, list = [];
  let sort = prefs()['sort_' + type] || 'az';
  const offs = [];

  const search = h('input.search', { type: 'search', placeholder: `Search ${label}  ( / )`, 'aria-label': 'Search', oninput: debounce((e) => { query = norm(e.target.value.trim()); apply(); }, 180) });
  const catSel = h('select', { 'aria-label': 'Category', onchange: async (e) => {
    const v = e.target.value;
    if (v !== 'all' && hidden(type, v) && !(await askPin('This category is locked.'))) { e.target.value = cat; return; }
    cat = v; apply();
  } });
  const sortSel = h('select', { 'aria-label': 'Sort', onchange: (e) => { sort = e.target.value; setPref('sort_' + type, sort); apply(); } },
    Object.entries(SORTS).map(([k, [n]]) => h('option', { value: k, selected: k === sort }, n)));
  const favToggle = h('button.chip', { type: 'button', 'aria-pressed': 'false', onclick: () => { favOnly = !favOnly; favToggle.classList.toggle('on', favOnly); favToggle.setAttribute('aria-pressed', favOnly); apply(); } }, icon('heart', 15), 'Favorites');
  const count = h('span.muted.small');
  const grid = h('div.vgrid');
  const cw = h('div.cw-wrap');
  const none = h('div.empty.inline', { hidden: true }, 'Nothing matches.');

  function fillCats() {
    const counts = new Map();
    for (const it of data.items) counts.set(it.c, (counts.get(it.c) || 0) + 1);
    clear(catSel).append(h('option', { value: 'all' }, 'All categories'),
      ...data.cats.filter((c) => counts.get(c.id)).map((c) => h('option', { value: c.id, selected: c.id === cat }, `${hidden(type, c.id) ? '🔒 ' : ''}${c.n} (${counts.get(c.id)})`)));
  }

  function apply() {
    const favs = new Set(favIds(type));
    list = data.items.filter((it) => !hidden(type, it.c) && (cat === 'all' || it.c === cat) && (!favOnly || favs.has(String(it.i))) && (!query || it._n.includes(query)));
    list.sort(SORTS[sort][1]);
    count.textContent = list.length.toLocaleString() + ' ' + label;
    cards.forEach((n) => n.remove());
    cards.clear();
    scrollEl.scrollTop = 0;
    layout(true);
    none.hidden = list.length > 0;
    cw.hidden = !!(query || favOnly || cat !== 'all');
  }
  // Windowed grid: only the cards on screen exist in the page, so 50,000 posters stay smooth.
  const cards = new Map();
  let geo = { cols: 1, colW: 156, rowH: 260 };
  const GAP = 18, PAD = 20;
  function layout(force) {
    const width = grid.clientWidth - PAD * 2;
    if (width <= 0) return;
    const cols = Math.max(1, Math.floor((width + GAP) / (156 + GAP)));
    const colW = (width - (cols - 1) * GAP) / cols;
    const rowH = colW * 1.5 + 84;
    if (force || cols !== geo.cols || Math.abs(colW - geo.colW) > 0.5) { cards.forEach((n) => n.remove()); cards.clear(); }
    geo = { cols, colW, rowH };
    const rows = Math.ceil(list.length / cols);
    grid.style.height = rows * rowH + PAD + 'px';
    const top = scrollEl.scrollTop - grid.offsetTop;
    const r0 = Math.max(0, Math.floor(top / rowH) - 2), r1 = Math.min(rows, Math.ceil((top + scrollEl.clientHeight) / rowH) + 2);
    const lo = r0 * cols, hi = Math.min(list.length, r1 * cols);
    for (const [i, n] of cards) if (i < lo || i >= hi) { n.remove(); cards.delete(i); }
    for (let i = lo; i < hi; i++) {
      if (cards.has(i)) continue;
      const n = posterCard(type, list[i], data, ctx);
      n.style.cssText = 'position:absolute;width:' + colW + 'px;left:' + (PAD + (i % cols) * (colW + GAP)) + 'px;top:' + (PAD + Math.floor(i / cols) * rowH) + 'px';
      grid.append(n);
      cards.set(i, n);
    }
  }
  function refreshCw() { clear(cw); const row = continueRow(type, data, ctx); if (row) cw.append(row); }
  ctx.refresh = () => { refreshCw(); };
  offs.push(on('lock', () => { fillCats(); apply(); refreshCw(); }));

  const scrollEl = h('div.scroll', cw, grid, none);
  let raf = 0;
  scrollEl.addEventListener('scroll', () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => layout(false)); }, { passive: true });
  const ro = new ResizeObserver(() => layout(false));
  ro.observe(scrollEl);
  clear(root).append(h('div.library',
    h('div.toolbar', search, catSel, sortSel, favToggle, count),
    scrollEl));
  fillCats(); refreshCw(); apply();
  ctx.focusSearch = () => search.focus();
  return { destroy() { ro.disconnect(); offs.forEach((f) => f()); ctx.refresh = null; ctx.focusSearch = null; } };
}
