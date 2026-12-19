// Programme guide grid: channels down, time across. Click a programme for details, a channel to watch.
import { h, icon, clear, modal, hm, dayLabel, debounce, norm } from './ui.js';
import * as api from './api.js';
import * as epg from './epg.js';
import { S, hidden } from './state.js';
import { VList } from './vlist.js';
import { logo, errorState, loadingState, emptyState } from './common.js';

const PPM = 5;            // pixels per minute
const SPAN = 6 * 60;      // minutes shown at once
const CH_W = 210;
const ROW_H = 56;
const floor30 = (t) => Math.floor(t / 1800000) * 1800000;

export async function mount(root, ctx) {
  const src = S.active;
  clear(root).append(loadingState('Loading channels…'));
  let data;
  try { data = await api.catalog(src, 'live'); } catch (e) { clear(root).append(errorState(e, () => ctx.go('guide'))); return { destroy() {} }; }
  for (const it of data.items) it._n = norm(it.n);

  let cat = 'all', query = '', onlyGuide = true, step = 0, list = [];
  const base = floor30(Date.now() - 3600000);
  const t0 = () => base + step * 6 * 3600000;
  const W = SPAN * PPM;
  const offs = [];

  const catSel = h('select', { 'aria-label': 'Category', onchange: (e) => { cat = e.target.value; apply(); } });
  const search = h('input.search', { type: 'search', placeholder: 'Search channels  ( / )', 'aria-label': 'Search channels', oninput: debounce((e) => { query = norm(e.target.value.trim()); apply(); }, 180) });
  const onlyChk = h('label.chip.on', h('input', { type: 'checkbox', checked: true, onchange: (e) => { onlyGuide = e.target.checked; onlyChk.classList.toggle('on', onlyGuide); apply(); } }), 'Only channels with a guide');
  const prev = h('button', { type: 'button', 'aria-label': 'Earlier', onclick: () => shift(-1) }, icon('down', 16));
  prev.firstChild.style.transform = 'rotate(90deg)';
  const nextB = h('button', { type: 'button', 'aria-label': 'Later', onclick: () => shift(1) }, icon('down', 16));
  nextB.firstChild.style.transform = 'rotate(-90deg)';
  const dayLbl = h('strong.g-day');
  const status = h('span.muted.small');

  const ticks = h('div.g-ticks', { style: { width: W + 'px' } });
  const head = h('div.g-head', h('div.g-corner', { style: { width: CH_W + 'px' } }, 'Channel'), h('div.g-ticks-wrap', ticks));
  const vl = new VList({
    rowH: ROW_H, overscan: 4, label: 'Guide',
    render: (it) => row(it),
    onRange: debounce((rows) => { epg.load(src, rows.map((r) => r.e || r.n), { to: Date.now() + 36 * 3600000, withDesc: true }); }, 250),
  });
  vl.inner.style.width = CH_W + W + 'px';
  vl.el.classList.add('g-scroll');
  vl.el.addEventListener('scroll', () => { ticks.style.transform = `translateX(${-vl.el.scrollLeft}px)`; }, { passive: true });
  const nowLine = h('div.g-now');
  vl.inner.append(nowLine);

  function drawTicks() {
    clear(ticks);
    const a = t0();
    for (let m = 0; m < SPAN; m += 30) ticks.append(h('div.g-tick', { style: { left: m * PPM + 'px', width: 30 * PPM + 'px' } }, hm(a + m * 60000)));
    dayLbl.textContent = dayLabel(a) + (dayLabel(a) !== dayLabel(a + SPAN * 60000 - 1) ? ' – ' + dayLabel(a + SPAN * 60000 - 1) : '');
    prev.disabled = step <= 0;
    nextB.disabled = step >= 5;
    placeNow();
  }
  function placeNow() {
    const m = (Date.now() - t0()) / 60000;
    nowLine.style.display = m >= 0 && m <= SPAN ? 'block' : 'none';
    nowLine.style.left = CH_W + m * PPM + 'px';
  }
  function shift(d) { step = Math.max(0, Math.min(5, step + d)); drawTicks(); vl.refresh(); vl.el.scrollLeft = 0; }

  function row(it) {
    const id = it.e || it.n;
    const a = t0(), b = a + SPAN * 60000;
    const progs = (epg.programmes(src, id) || []).filter((p) => p[1] > a && p[0] < b);
    const line = h('div.g-line', { style: { width: W + 'px' } });
    if (!progs.length) line.append(h('div.g-empty', epg.info.state === 'loading' ? 'Loading guide…' : 'No guide data'));
    const nowT = Date.now();
    for (const p of progs) {
      const l = (Math.max(p[0], a) - a) / 60000 * PPM, w = (Math.min(p[1], b) - Math.max(p[0], a)) / 60000 * PPM - 2;
      line.append(h('button.g-prog', { type: 'button', class: p[0] <= nowT && p[1] > nowT ? 'now' : p[1] <= nowT ? 'past' : '', style: { left: l + 'px', width: Math.max(2, w) + 'px' }, title: p[2], onclick: () => details(it, p) },
        h('span.g-t', p[2] || 'Untitled'), w > 90 ? h('span.g-time', `${hm(p[0])} – ${hm(p[1])}`) : null));
    }
    return h('div.g-row', h('button.g-ch', { type: 'button', style: { width: CH_W + 'px' }, onclick: () => ctx.go('live', { play: it.i }), title: 'Watch ' + it.n }, logo(it.l, it.n, 'sm'), h('span.g-name', it.n)), line);
  }

  function details(it, p) {
    const m = modal({
      title: p[2] || 'Programme',
      body: h('div', h('p.muted', `${dayLabel(p[0])}, ${hm(p[0])} – ${hm(p[1])} · ${it.n}`), p[3] ? h('p', p[3]) : h('p.muted', 'No description from the guide.')),
      actions: [h('button', { type: 'button', onclick: () => m.close() }, 'Close'), h('button.primary', { type: 'button', onclick: () => { m.close(); ctx.go('live', { play: it.i }); } }, icon('play', 16), h('span', 'Watch channel'))],
    });
  }

  function apply() {
    list = data.items.filter((it) => !hidden('live', it.c) && (cat === 'all' || it.c === cat) && (!onlyGuide || it.e) && (!query || it._n.includes(query)));
    count.textContent = list.length.toLocaleString() + ' channels';
    vl.setItems(list);
    none.hidden = list.length > 0;
    none.textContent = onlyGuide && !data.items.some((i) => i.e) ? 'This playlist has no guide ids. Turn off "Only channels with a guide" to see all channels.' : 'No channels match.';
  }
  const count = h('span.muted.small');
  const none = h('div.empty.inline', { hidden: true });

  const counts = new Map();
  for (const it of data.items) if (it.e) counts.set(it.c, (counts.get(it.c) || 0) + 1);
  catSel.append(h('option', { value: 'all' }, 'All categories'), ...data.cats.filter((c) => counts.get(c.id)).map((c) => h('option', { value: c.id }, `${c.n} (${counts.get(c.id)})`)));

  offs.push(epg.onUpdate(debounce(() => {
    vl.refresh();
    status.textContent = epg.info.state === 'loading' ? 'Loading the guide…' : epg.info.state === 'error' ? 'Guide error: ' + epg.info.error : epg.info.state === 'none' ? 'This playlist has no programme guide.' : epg.info.state === 'empty' ? 'The provider returned an empty guide.' : '';
  }, 150)));

  clear(root).append(h('div.guide',
    h('div.toolbar', search, catSel, onlyChk, h('span.grow'), status, prev, dayLbl, nextB),
    head, vl.el, none, h('div.g-foot', count)));
  drawTicks();
  apply();
  ctx.focusSearch = () => search.focus();
  if (!data.items.some((i) => i.e)) { onlyGuide = false; onlyChk.classList.remove('on'); onlyChk.querySelector('input').checked = false; apply(); }
  const tick = setInterval(() => { placeNow(); vl.refresh(); }, 60000);
  requestAnimationFrame(() => { vl.el.scrollLeft = 0; });
  return { destroy() { clearInterval(tick); offs.forEach((f) => f()); vl.destroy(); ctx.focusSearch = null; } };
}
