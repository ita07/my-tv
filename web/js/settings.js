// Settings: playlists, parental control, playback, about. Also the "add playlist" dialog.
import { h, icon, clear, modal, toast, confirmBox, bytes } from './ui.js';
import * as api from './api.js';
import * as epg from './epg.js';
import { S, loadAll, prefs, setPref, setUnlocked, lockedCount, emit } from './state.js';
import { askPin } from './common.js';
import { remoteSection } from './tvremote.js';

// ---- add playlist
export function addSourceDialog(onDone, first = false) {
  let tab = 'link';
  const err = h('div.form-error', { role: 'alert' });
  const name = h('input', { type: 'text', placeholder: 'Name (optional)', 'aria-label': 'Name', maxlength: 60 });
  const link = h('input', { type: 'url', placeholder: 'http://provider.com/get.php?username=…&password=…', 'aria-label': 'Playlist link', spellcheck: false, autocomplete: 'off' });
  const host = h('input', { type: 'text', placeholder: 'http://provider.com:8080', 'aria-label': 'Server address', spellcheck: false });
  const user = h('input', { type: 'text', placeholder: 'Username', 'aria-label': 'Username', autocomplete: 'off' });
  const pass = h('input', { type: 'password', placeholder: 'Password', 'aria-label': 'Password', autocomplete: 'off' });
  const epgIn = h('input', { type: 'url', placeholder: 'Guide (XMLTV) link, optional', 'aria-label': 'Guide link', spellcheck: false });
  const fileIn = h('input', { type: 'file', accept: '.m3u,.m3u8,text/plain', 'aria-label': 'Playlist file' });
  const panes = {
    link: h('div.form', h('label', 'Playlist link', link), h('p.hint', 'Paste the M3U or provider link you were given. Links with a username and password load the fastest and include Movies and Series.')),
    xtream: h('div.form', h('label', 'Server', host), h('div.two', h('label', 'Username', user), h('label', 'Password', pass))),
    file: h('div.form', h('label', 'M3U file', fileIn), h('p.hint', 'A playlist file stored on this computer. Large files can take a minute to read.')),
  };
  const paneBox = h('div');
  const tabs = h('div.tabs.seg', { role: 'tablist' });
  const busy = h('span.muted.small');
  const go = h('button.primary', { type: 'button' }, 'Add playlist');

  function draw() {
    clear(tabs).append(...[['link', 'Link'], ['xtream', 'Login'], ['file', 'File']].map(([k, l]) => h('button', { type: 'button', role: 'tab', class: k === tab ? 'on' : '', 'aria-selected': k === tab, onclick: () => { tab = k; err.textContent = ''; draw(); } }, l)));
    clear(paneBox).append(panes[tab]);
  }
  async function submit() {
    err.textContent = '';
    go.disabled = true; busy.textContent = 'Checking the playlist… this can take a moment.';
    try {
      if (tab === 'file') {
        const f = fileIn.files[0];
        if (!f) throw new Error('Choose a playlist file first.');
        await api.upload('/api/sources/file?' + api.q({ name: name.value.trim() || f.name }), await f.text());
      } else if (tab === 'link') {
        if (!link.value.trim()) throw new Error('Paste your playlist link first.');
        await api.post('/api/sources', { name: name.value, link: link.value, epgUrl: epgIn.value });
      } else {
        await api.post('/api/sources', { name: name.value, host: host.value.trim(), user: user.value.trim(), pass: pass.value, epgUrl: epgIn.value });
      }
      await loadAll();
      m.close();
      toast('Playlist added');
      onDone && onDone();
    } catch (e) { err.textContent = e.message; } finally { go.disabled = false; busy.textContent = ''; }
  }
  go.addEventListener('click', submit);
  const m = modal({
    title: first ? 'Add your first playlist' : 'Add a playlist', wide: false,
    body: h('div', tabs, paneBox, h('div.form', h('label', 'Name', name), tab === 'file' ? null : h('label', 'Programme guide', epgIn)), err, busy),
    actions: first ? [go] : [h('button', { type: 'button', onclick: () => m.close() }, 'Cancel'), go],
  });
  draw();
  m.el.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.tagName === 'INPUT' && e.target.type !== 'file') submit(); });
  return m;
}

function pinDialog(mode, done) {
  const cur = h('input.pin-input', { type: 'password', inputmode: 'numeric', maxlength: 4, placeholder: '••••', 'aria-label': 'Current PIN' });
  const a = h('input.pin-input', { type: 'password', inputmode: 'numeric', maxlength: 4, placeholder: '••••', 'aria-label': 'New PIN' });
  const b = h('input.pin-input', { type: 'password', inputmode: 'numeric', maxlength: 4, placeholder: '••••', 'aria-label': 'Repeat new PIN' });
  const err = h('div.form-error', { role: 'alert' });
  const save = async () => {
    try {
      if (mode === 'remove') { await api.post('/api/pin', { action: 'clear', pin: cur.value }); S.pinSet = false; setUnlocked(true); S.user.locked = {}; emit('lock'); toast('Parental control removed'); }
      else {
        if (!/^\d{4}$/.test(a.value)) throw new Error('The PIN must be 4 digits.');
        if (a.value !== b.value) throw new Error('The two PINs are different.');
        await api.post('/api/pin', { action: 'set', pin: a.value, old: cur.value });
        S.pinSet = true; setUnlocked(false); toast('PIN saved');
      }
      m.close(); done();
    } catch (e) { err.textContent = e.message; }
  };
  const needCur = S.pinSet;
  const m = modal({
    title: mode === 'remove' ? 'Remove parental control' : S.pinSet ? 'Change PIN' : 'Set a PIN',
    body: h('div.form',
      mode !== 'remove' && !S.pinSet ? h('p.muted', 'Choose a 4-digit PIN. Categories you lock (with the padlock in Live TV, Movies and Series) stay hidden until it is entered. This is a family filter, not strong security.') : null,
      needCur ? h('label', 'Current PIN', cur) : null,
      mode === 'remove' ? null : h('label', 'New PIN', a), mode === 'remove' ? null : h('label', 'Repeat new PIN', b), err),
    actions: [h('button', { type: 'button', onclick: () => m.close() }, 'Cancel'), h('button.primary', { type: 'button', onclick: save }, 'Save')],
  });
}

export async function mount(root, ctx) {
  const box = h('div.settings');
  const section = (title, ...kids) => h('section.card-box', h('h2', title), ...kids);

  async function render() {
    clear(box);
    // Playlists
    const list = h('div.src-list');
    for (const s of S.sources) {
      const meta = h('span.muted.small', s.kind === 'xtream' ? `Provider login · ${s.xtream.user}@${new URL(s.xtream.base).host}` : s.kind === 'file' ? 'File on this computer' : 'Playlist link');
      const acct = h('span.muted.small');
      list.append(h('div.src', { class: s.id === S.active ? 'active' : '' },
        h('div.src-main', h('strong', s.name, s.id === S.active ? h('span.badge', 'In use') : null), meta, acct),
        h('div.src-actions',
          s.id !== S.active ? h('button', { type: 'button', onclick: async () => { await api.post('/api/active', { id: s.id }); S.active = s.id; epg.reset(); ctx.reload(); } }, 'Use') : null,
          h('button', { type: 'button', title: 'Reload channels from the provider', onclick: async () => { await api.post(`/api/sources/${s.id}/refresh`); api.dropCatalogs(s.id); epg.reset(); toast('Playlist will reload from the provider'); } }, icon('refresh', 16), h('span', 'Refresh')),
          h('button', { type: 'button', onclick: () => editSource(s) }, icon('edit', 16), h('span', 'Edit')),
          h('button.icon-btn', { type: 'button', 'aria-label': 'Delete ' + s.name, onclick: async () => {
            if (!(await confirmBox('Delete playlist', `Remove "${s.name}"? Its favorites and history on this computer are kept only for this list and will no longer be shown.`, 'Delete', true))) return;
            await api.del('/api/sources/' + s.id); api.dropCatalogs(s.id); await loadAll(); ctx.reload();
          } }, icon('trash', 16)))));
      const check = () => {
        acct.classList.remove('err');
        acct.textContent = 'Checking account…';
        api.get('/api/account?' + api.q({ src: s.id })).then((x) => { acct.textContent = `${x.status || 'Active'}${x.exp ? ' · expires ' + new Date(x.exp * 1000).toLocaleDateString() : ''}${x.maxConn ? ` · ${x.activeConn}/${x.maxConn} connections` : ''}`; })
          .catch((e) => { acct.classList.add('err'); acct.textContent = 'Account check failed: ' + e.message + ' '; acct.append(h('button.link', { type: 'button', onclick: check }, 'Retry')); });
      };
      if (s.kind === 'xtream') check();
    }
    if (!S.sources.length) list.append(h('p.muted', 'No playlists yet.'));
    box.append(section('Playlists', list, h('button.primary', { type: 'button', onclick: () => addSourceDialog(() => ctx.reload()) }, icon('plus', 16), h('span', 'Add a playlist'))));

    // Parental
    box.append(section('Parental control',
      h('p.muted', S.pinSet ? `A PIN is set. ${lockedCount()} categories are locked for this playlist.${S.unlocked ? ' They are unlocked right now.' : ''}` : 'Protect categories with a 4-digit PIN. Locked categories are hidden from lists, search and favorites until the PIN is entered.'),
      h('div.btn-row',
        h('button.primary', { type: 'button', onclick: () => pinDialog('set', render) }, S.pinSet ? 'Change PIN' : 'Set a PIN'),
        S.pinSet && S.unlocked ? h('button', { type: 'button', onclick: () => { setUnlocked(false); toast('Locked categories are hidden again'); render(); } }, icon('lock', 16), h('span', 'Lock now')) : null,
        S.pinSet && !S.unlocked && lockedCount() ? h('button', { type: 'button', onclick: async () => { if (await askPin('Unlock locked categories')) render(); } }, icon('unlock', 16), h('span', 'Unlock')) : null,
        S.pinSet ? h('button.danger', { type: 'button', onclick: () => pinDialog('remove', render) }, 'Remove PIN') : null)));

    box.append(remoteSection());

    // Playback
    const sel = (key, opts) => h('select', { 'aria-label': key, onchange: (e) => setPref(key, e.target.value) }, opts.map(([v, l]) => h('option', { value: v, selected: prefs()[key] === v }, l)));
    box.append(section('Playback',
      h('div.form',
        h('label', 'Live stream format', sel('liveFormat', [['auto', 'Automatic (HLS, then TS)'], ['hls', 'HLS only'], ['ts', 'MPEG-TS only']]), h('span.hint', 'Only applies to provider logins. If a channel keeps failing, try the other format.')),
        h('label', 'Picture size', sel('aspect', [['fit', 'Fit'], ['fill', 'Fill (crop)'], ['stretch', 'Stretch']])),
        h('label', 'Open on start', sel('startView', [['live', 'Live TV'], ['guide', 'Guide'], ['movies', 'Movies'], ['series', 'Series'], ['favorites', 'Favorites']])))));

    // About
    box.append(section('Keyboard shortcuts',
      h('dl.keys', ...[['/', 'Search'], ['Space / K', 'Play or pause'], ['← →', 'Skip 10 seconds (movies)'], ['↑ ↓', 'Volume (in a movie), or move in a list'], ['Page Up / Down', 'Previous / next channel'], ['Enter', 'Play the highlighted channel'], ['F', 'Fullscreen, or favorite in a list'], ['M', 'Mute'], ['A', 'Change picture size'], ['N', 'Next episode'], ['Esc', 'Close player or dialog']].flatMap(([k, d]) => [h('dt', h('kbd', k)), h('dd', d)]))));
    box.append(section('Your data', h('p.muted', 'Playlists, favorites, history and recordings are stored in the data folder next to the app, on this computer only. The data folder contains your provider login: do not share it.'),
      h('p.muted.small', 'My TV does not include any channels or content. Use only playlists you are entitled to use.')));
  }

  function editSource(s) {
    const nm = h('input', { type: 'text', value: s.name, maxlength: 60, 'aria-label': 'Name' });
    const ep = h('input', { type: 'url', value: s.epgUrl || '', placeholder: 'Leave empty to use the provider guide', 'aria-label': 'Guide link' });
    const m = modal({
      title: 'Edit playlist',
      body: h('div.form', h('label', 'Name', nm), h('label', 'Programme guide link', ep)),
      actions: [h('button', { type: 'button', onclick: () => m.close() }, 'Cancel'), h('button.primary', { type: 'button', onclick: async () => {
        try { await api.patch('/api/sources/' + s.id, { name: nm.value, epgUrl: ep.value }); await loadAll(); epg.reset(); m.close(); render(); } catch (e) { toast(e.message, 'error'); }
      } }, 'Save')],
    });
  }

  clear(root).append(h('div.scroll', box));
  await render();
  return { destroy() {} };
}
