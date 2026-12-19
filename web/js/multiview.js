// Multiview: watch up to four live channels at once. Each running slot uses one provider connection.
import { h, icon, clear, modal, norm, debounce } from './ui.js';
import * as api from './api.js';
import { S, hidden } from './state.js';
import { Player } from './player.js';
import { logo, errorState, loadingState } from './common.js';

export async function mount(root, ctx) {
  const src = S.active;
  clear(root).append(loadingState('Loading channels…'));
  let data;
  try { data = await api.catalog(src, 'live'); } catch (e) { clear(root).append(errorState(e, () => ctx.go('multiview'))); return { destroy() {} }; }
  for (const it of data.items) it._n = norm(it.n);

  let count = 4;
  let audio = 0;
  const slots = [null, null, null, null]; // {item, player}
  const grid = h('div.mv-grid');

  function pick(i) {
    const input = h('input.search', { type: 'search', placeholder: 'Search channels', 'aria-label': 'Search channels' });
    const results = h('div.mv-results');
    const show = () => {
      const q = norm(input.value.trim());
      const found = data.items.filter((it) => !hidden('live', it.c) && (!q || it._n.includes(q))).slice(0, 80);
      clear(results).append(...found.map((it) => h('button.row.ch.static', { type: 'button', onclick: () => { m.close(); assign(i, it); } }, logo(it.l, it.n), h('div.ch-main', h('div.ch-name', it.n), h('div.ch-sub.muted', data.catName.get(it.c) || '')))));
      if (!found.length) results.append(h('p.muted', 'No channels match.'));
    };
    input.addEventListener('input', debounce(show, 150));
    const m = modal({ title: 'Choose a channel', body: h('div', input, results) });
    show();
  }

  function assign(i, it) {
    if (slots[i]) slots[i].player.destroy();
    const player = new Player({ compact: true });
    slots[i] = { item: it, player };
    if (slots.every((s, k) => k >= count || !s || k === i)) audio = i;
    player.play({ kind: 'live', src, type: 'live', id: it.i, title: it.n });
    syncAudio();
    render();
  }
  function remove(i) { if (slots[i]) { slots[i].player.destroy(); slots[i] = null; } render(); }
  function syncAudio() { slots.forEach((s, i) => { if (s) s.player.video.muted = i !== audio; }); }

  function render() {
    clear(grid);
    grid.className = 'mv-grid n' + count;
    for (let i = 0; i < count; i++) {
      const s = slots[i];
      if (!s) { grid.append(h('button.mv-slot.empty', { type: 'button', onclick: () => pick(i) }, icon('plus', 28), h('span', 'Add a channel'))); continue; }
      const cell = h('div.mv-slot', { class: i === audio ? 'audio' : '' },
        s.player.el,
        h('div.mv-bar',
          h('button', { type: 'button', title: 'Hear this one', 'aria-pressed': i === audio, onclick: () => { audio = i; syncAudio(); render(); } }, icon(i === audio ? 'vol' : 'mute', 16)),
          h('button', { type: 'button', title: 'Change channel', onclick: () => pick(i) }, icon('tv', 16)),
          h('button', { type: 'button', title: 'Close', onclick: () => remove(i) }, icon('x', 16))));
      grid.append(cell);
    }
    for (let i = count; i < 4; i++) if (slots[i]) { slots[i].player.destroy(); slots[i] = null; }
  }

  const layout = h('div.seg', [['2', 2], ['4', 4]].map(([l, n]) => h('button', { type: 'button', class: n === count ? 'on' : '', onclick: (e) => { count = n; if (audio >= n) audio = 0; [...layout.children].forEach((b) => b.classList.toggle('on', b === e.currentTarget)); render(); } }, l + ' screens')));
  clear(root).append(h('div.multiview', h('div.toolbar', h('h2', 'Multiview'), layout, h('span.muted.small', 'Every running screen uses one connection from your provider.')), grid));
  render();
  return { destroy() { slots.forEach((s) => s && s.player.destroy()); } };
}
