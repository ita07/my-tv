// Recordings of live channels.
import { h, icon, clear, toast, bytes, confirmBox, dur } from './ui.js';
import * as api from './api.js';
import { Player } from './player.js';
import { emptyState } from './common.js';

export async function mount(root, ctx) {
  const player = new Player();
  const listBox = h('div.rec-list');
  const stage = h('div.rec-stage', player.el);
  let timer;

  async function load() {
    let d;
    try { d = await api.get('/api/rec'); } catch (e) { clear(listBox).append(emptyState('Could not load recordings', e.message)); return; }
    clear(listBox);
    if (d.active.length) {
      listBox.append(h('h3', 'Recording now'));
      for (const a of d.active.filter((x) => x.active)) {
        listBox.append(h('div.rec-item.live', h('span.dot'), h('div.rec-main', h('strong', a.name), h('span.muted.small', `${bytes(a.bytes)} · ${dur((Date.now() - a.started) / 1000)}`)),
          h('button', { type: 'button', onclick: async () => { await api.post('/api/rec/stop', { id: a.id }); toast('Recording stopped'); setTimeout(load, 600); } }, 'Stop')));
      }
      for (const a of d.active.filter((x) => !x.active && x.error)) listBox.append(h('div.rec-item', h('div.rec-main', h('strong', a.name), h('span.small.err', a.error))));
    }
    listBox.append(h('h3', 'Saved'));
    if (!d.files.length) listBox.append(emptyState('No recordings yet', 'While watching a channel, press the record button in the player. Recordings are saved in the data folder.'));
    for (const f of d.files) {
      const name = f.file.replace(/\.ts$/, '');
      listBox.append(h('div.rec-item', h('div.rec-main', h('strong', name), h('span.muted.small', `${bytes(f.size)} · ${new Date(f.at).toLocaleString()}`)),
        h('button', { type: 'button', onclick: () => { player.play({ kind: 'rec', file: f.file, title: name }); } }, icon('play', 16), h('span', 'Play')),
        h('button.icon-btn', { type: 'button', 'aria-label': 'Delete ' + name, onclick: async () => {
          if (!(await confirmBox('Delete recording', `Delete "${name}"? This cannot be undone.`, 'Delete', true))) return;
          try { await api.del('/api/rec?' + api.q({ file: f.file })); load(); } catch (e) { toast(e.message, 'error'); }
        } }, icon('trash', 16))));
    }
  }
  clear(root).append(h('div.recordings', h('div.rec-left', h('div.toolbar', h('h2', 'Recordings')), listBox), stage));
  await load();
  timer = setInterval(load, 8000);
  return { destroy() { clearInterval(timer); player.destroy(); } };
}
