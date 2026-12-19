// Everything marked as a favorite, in one place.
import { h, icon, clear, toast } from './ui.js';
import * as api from './api.js';
import { S, favIds, hidden, toggleFav, on } from './state.js';
import { logo, emptyState, loadingState } from './common.js';
import { posterCard } from './library.js';

export async function mount(root, ctx, params = {}) {
  const src = S.active;
  let tab = params.tab || 'live';
  const offs = [];
  const body = h('div.scroll');
  const tabs = h('div.tabs', { role: 'tablist' });

  async function render() {
    clear(tabs).append(...[['live', 'Channels'], ['movie', 'Movies'], ['series', 'Series']].map(([k, l]) =>
      h('button.tab', { type: 'button', role: 'tab', 'aria-selected': k === tab, class: k === tab ? 'on' : '', onclick: () => { tab = k; render(); } }, l, h('span.tab-n', favIds(k).length || ''))));
    clear(body).append(loadingState());
    let data;
    try { data = await api.catalog(src, tab); } catch (e) { clear(body).append(emptyState('Could not load', e.message)); return; }
    const ids = favIds(tab).filter((id) => data.byId.has(id) && !hidden(tab, data.byId.get(id).c));
    if (!ids.length) {
      clear(body).append(emptyState('No favorites yet', tab === 'live' ? 'Tap the heart on a channel to keep it here.' : 'Tap the heart on a poster to keep it here.'));
      return;
    }
    if (tab === 'live') {
      clear(body).append(h('div.fav-list', ids.map((id) => {
        const it = data.byId.get(id);
        return h('div.row.ch.static', { tabindex: 0, role: 'button', onclick: () => ctx.go('live', { play: it.i }), onkeydown: (e) => { if (e.key === 'Enter') ctx.go('live', { play: it.i }); } },
          logo(it.l, it.n), h('div.ch-main', h('div.ch-name', it.n), h('div.ch-sub.muted', data.catName.get(it.c) || '')),
          h('button.row-fav.on', { type: 'button', 'aria-label': 'Remove from favorites', onclick: (e) => { e.stopPropagation(); toggleFav('live', it.i); toast('Removed from favorites'); render(); } }, icon('heart', 16)));
      })));
    } else {
      clear(body).append(h('div.grid', ids.map((id) => posterCard(tab, data.byId.get(id), data, ctx))));
    }
  }
  ctx.refresh = () => render();
  clear(root).append(h('div.library', h('div.toolbar', h('h2', 'Favorites'), tabs), body));
  render();
  offs.push(on('lock', render));
  return { destroy() { offs.forEach((f) => f()); ctx.refresh = null; } };
}
