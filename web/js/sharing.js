// Sharing tab: every active share link, who is watching, and controls to change or stop it.
import { h, icon, clear, toast, confirmBox } from './ui.js';
import * as api from './api.js';
import { emptyState } from './common.js';
import { DURATIONS, copy, left, chipPoll } from './share.js';

const WINGET = 'winget install Cloudflare.cloudflared';

export async function mount(root) {
  const list = h('div.share-list');
  const tunnel = h('div.tunnel-card');
  const stopAll = h('button.danger', { type: 'button', hidden: true, onclick: async () => {
    if (!(await confirmBox('Stop all sharing', 'Everyone watching will be disconnected and every link will stop working.', 'Stop all', true))) return;
    try { await api.post('/api/share/stopall', {}); toast('Stopped all sharing'); load(); chipPoll(); } catch (e) { toast(e.message, 'error'); }
  } }, 'Stop all');
  const cards = new Map(); // key -> { el, update }
  let alive = true, timer;

  function card(s) {
    const title = h('strong.share-title');
    const stat = h('span.muted.small');
    const fill = h('i');
    const link = h('input', { type: 'text', readonly: true, 'aria-label': 'Share link', onfocus: (e) => e.target.select() });
    const where = h('span.tag');
    const max = h('input', { type: 'number', min: 1, max: 50, step: 1, 'aria-label': 'People at once' });
    const ends = h('span.muted.small');
    const sel = h('select', { 'aria-label': 'Change how long' }, h('option', { value: '', selected: true }, 'Change…'), ...DURATIONS.map(([v, l]) => h('option', { value: String(v) }, v === 0 ? l : 'Another ' + l)));
    let cur = s;
    const save = async (body, msg) => {
      try { await api.post('/api/share/update', { key: cur.key, ...body }); toast(msg); load(); } catch (e) { toast(e.message, 'error'); }
    };
    max.addEventListener('change', () => { const n = Math.floor(+max.value); if (n >= 1 && n <= 50) save({ max: n }, `Now up to ${n} ${n === 1 ? 'person' : 'people'} at once`); else { max.value = cur.max; toast('Type a number from 1 to 50', 'error'); } });
    sel.addEventListener('change', () => { if (sel.value === '') return; const v = +sel.value; sel.value = ''; save({ minutes: v }, v === 0 ? 'This share now stays on until you stop it' : 'Time extended'); });
    const el = h('div.share-card',
      h('div.share-top', h('div.share-head', icon('share', 18), title, where), h('button.danger', { type: 'button', onclick: async () => {
        if (!(await confirmBox('Stop sharing', `Stop sharing “${cur.title}”? Anyone watching is disconnected and the link stops working.`, 'Stop sharing', true))) return;
        try { await api.post('/api/share/stop', { key: cur.key }); toast('Stopped sharing ' + cur.title); load(); chipPoll(); } catch (e) { toast(e.message, 'error'); }
      } }, 'Stop')),
      h('div.share-watch', stat, h('div.bar.lg', fill)),
      h('div.copyrow', link, h('button.primary', { type: 'button', onclick: () => copy(cur.link || cur.localLink) }, icon('copy', 16), h('span', 'Copy'))),
      h('div.share-opts', h('label', 'People at once', max), h('div.share-ends', ends, sel)));
    return {
      el,
      update(n) {
        cur = n;
        title.textContent = n.title;
        stat.textContent = `${n.viewers} of ${n.max} watching${n.error ? ' · ' + n.error : ''}`;
        stat.classList.toggle('err', !!n.error);
        fill.style.width = Math.min(100, (n.viewers / n.max) * 100) + '%';
        const url = n.link || n.localLink;
        if (link.value !== url) link.value = url;
        where.textContent = n.link ? 'Public link' : 'This PC only';
        where.classList.toggle('warn', !n.link);
        if (document.activeElement !== max) max.value = n.max;
        ends.textContent = left(n.expires);
        ends.classList.toggle('forever', !n.expires);
      },
    };
  }

  function drawTunnel(t) {
    let text;
    if (t.state === 'on' && t.url) text = [h('span.dot.on'), h('span', ['Public tunnel is on (', h('strong', new URL(t.url).host), ').'])];
    else if (t.state === 'starting') text = [h('span.dot'), h('span', 'Opening the public tunnel…')];
    else if (t.state === 'error') text = [h('span.dot.bad'), h('span', 'The public tunnel failed: ' + (t.error || 'unknown error') + ' It will be tried again the next time you share.')];
    else if (!t.available) text = [h('span.dot.bad'), h('span', ['The free public link needs a small program. Install it once with ', h('code', WINGET), ' and then share again.'])];
    else text = [h('span.dot'), h('span', 'Public tunnel is off. It opens by itself when you share and closes a minute after the last share stops.')];
    clear(tunnel).append(...text);
  }

  async function load() {
    if (!alive) return;
    let d;
    try { d = await api.get('/api/share'); } catch (e) { if (!cards.size) clear(list).append(emptyState('Could not load sharing', e.message)); return; }
    if (!alive) return;
    drawTunnel(d.tunnel);
    stopAll.hidden = !d.sessions.length;
    const seen = new Set(d.sessions.map((s) => s.key));
    for (const [k, c] of cards) if (!seen.has(k)) { c.el.remove(); cards.delete(k); }
    if (!d.sessions.length) {
      if (!list.querySelector('.empty')) clear(list).append(emptyState('Nothing is being shared', 'Play a live channel in Live TV and press the Share button in the player. Links you start will be managed here.'));
      return;
    }
    list.querySelector('.empty')?.remove();
    for (const s of d.sessions) {
      let c = cards.get(s.key);
      if (!c) { c = card(s); cards.set(s.key, c); list.append(c.el); }
      c.update(s);
    }
  }

  clear(root).append(h('div.sharing', h('div.toolbar', h('h2', 'Sharing'), h('span.grow'), stopAll), h('div.scroll', tunnel, list)));
  await load();
  timer = setInterval(load, 3000);
  return { destroy() { alive = false; clearInterval(timer); } };
}
