// Sharing a live channel with people you know: setup dialog, manager and the "Sharing" chip.
import { h, icon, toast, modal, clear } from './ui.js';
import * as api from './api.js';
import { prefs, setPref } from './state.js';

const MBPS = 6; // rough upload needed per viewer for an HD channel
const WINGET = 'winget install Cloudflare.cloudflared';

export const DURATIONS = [[60, '1 hour'], [180, '3 hours'], [360, '6 hours'], [720, '12 hours'], [1440, '24 hours'], [0, 'Until I stop it']];
export const copy = async (text, ok = 'Link copied') => {
  try { await navigator.clipboard.writeText(text); toast(ok); } catch { toast('Could not copy. Select the link and copy it by hand.', 'error'); }
};
export const left = (ms) => {
  if (!ms) return 'Stays on until you stop it';
  const m = Math.max(0, Math.round((ms - Date.now()) / 60000));
  return m >= 90 ? 'Ends in ' + Math.round(m / 60) + ' hours' : 'Ends in ' + m + ' min';
};

// Setup dialog. `media` is the live channel being watched. Calls onStarted(session) once the share runs.
let opening = false; // from the click until the dialog is closed: more clicks must not stack more dialogs
export async function shareDialog(media, onStarted) {
  if (opening) return null;
  opening = true;
  let info = { sessions: [], tunnel: { available: false } };
  try { info = await api.get('/api/share'); } catch { /* shown below if it matters */ }
  const mine = info.sessions.find((s) => String(s.channel) === String(media.id));

  const max = h('input', { type: 'number', min: 1, max: 50, step: 1, value: mine ? mine.max : prefs().shareMax || 3, 'aria-label': 'People at once' });
  const hint = h('div.hint');
  const upd = () => { const n = Math.max(1, Math.min(50, +max.value || 1)); hint.textContent = `About ${n * MBPS} Mbps of upload speed (${MBPS} Mbps for each person) for a full HD channel.`; };
  max.addEventListener('input', upd); upd();
  const pm = prefs().shareMinutes;
  const mins = h('select', { 'aria-label': 'How long' }, DURATIONS.map(([v, l]) => h('option', { value: v, selected: v === (pm === undefined ? 180 : pm) }, l)));
  const base = h('input', { type: 'url', placeholder: 'https://my-tv.example.com', value: prefs().shareBase || '', 'aria-label': 'Your tunnel address' });
  const via = { cloudflare: 'cloudflare', custom: 'custom', local: 'local' };
  const radios = [
    ['cloudflare', 'Free public link (Cloudflare)', 'Recommended. No account needed. My TV opens the tunnel for you and closes it when you stop sharing.'],
    ['custom', 'My own tunnel address', 'Use ngrok or another tunnel you started yourself, pointing at the share port shown after you start.'],
    ['local', 'This PC only (test)', 'Makes a link that works on this PC only, for trying it out.'],
  ];
  let pick = prefs().shareVia && via[prefs().shareVia] ? prefs().shareVia : 'cloudflare';
  const rows = radios.map(([v, t, d]) => {
    const r = h('input', { type: 'radio', name: 'share-via', value: v, checked: v === pick, onchange: () => { pick = v; sync(); } });
    return h('label.radio', r, h('span', h('strong', t), h('small', d)));
  });
  const baseRow = h('label', 'Your tunnel address', base);
  const missing = h('div.notice', { hidden: true },
    h('strong', 'The free link needs one small program (cloudflared).'),
    h('p', 'Install it once with this command in PowerShell, then press Start sharing again:'),
    h('div.code', WINGET, h('button', { type: 'button', onclick: () => copy(WINGET, 'Command copied') }, icon('copy', 14))));
  const err = h('div.form-error', { role: 'alert' });
  const sync = () => { baseRow.hidden = pick !== 'custom'; missing.hidden = !(pick === 'cloudflare' && !info.tunnel.available); };
  sync();

  const go = async () => {
    err.textContent = '';
    const n = Math.max(1, Math.min(50, Math.floor(+max.value) || 0));
    if (!n) { err.textContent = 'Type how many people can watch at once (1 to 50).'; return; }
    if (pick === 'custom' && !/^https?:\/\//i.test(base.value.trim())) { err.textContent = 'Type the full address of your tunnel, starting with https://'; return; }
    start.disabled = true; start.textContent = pick === 'cloudflare' ? 'Opening the tunnel…' : 'Starting…';
    try {
      const r = await api.post('/api/share', { src: media.src, id: media.id, title: media.title, max: n, minutes: +mins.value, via: pick, base: base.value.trim() });
      setPref('shareMax', n); setPref('shareMinutes', +mins.value); setPref('shareVia', pick); if (pick === 'custom') setPref('shareBase', base.value.trim());
      if (r.needsInstall) { info.tunnel = r.tunnel; sync(); missing.hidden = false; start.disabled = false; start.textContent = 'Start sharing'; return; }
      if (r.note && pick === 'cloudflare') {
        info.tunnel = r.tunnel;
        sync();
        toast('The public link could not be opened: ' + r.note, 'error');
      }
      dlg.close();
      onStarted && onStarted(r.session);
      resultDialog(r.session, r.note);
    } catch (e) { err.textContent = e.message; start.disabled = false; start.textContent = 'Start sharing'; }
  };
  const start = h('button.primary', { type: 'button', onclick: go }, mine ? 'Update sharing' : 'Start sharing');
  const dlg = modal({
    title: 'Share this channel',
    body: h('div.form',
      h('p.muted', `“${media.title || 'This channel'}” will be sent from this PC to the people you give the link to. Anyone with the link can watch until it ends or you stop it, so only send it to people you know.`),
      h('div.grid2', h('label', 'People at once', max), h('label', 'Stop sharing after', mins)),
      hint,
      h('div.radios', ...rows), baseRow, missing,
      h('p.muted.small', 'Your provider login is never shared. Only this channel is sent, over one connection to your provider however many people watch.'),
      err),
    actions: [h('button', { type: 'button', onclick: () => dlg.close() }, 'Cancel'), start],
    onclose: () => { opening = false; },
  });
  return dlg;
}

// Shown right after starting: the link to send.
export function resultDialog(s, note) {
  const link = s.link || s.localLink;
  const input = h('input', { type: 'text', readonly: true, value: link, 'aria-label': 'Share link', onfocus: (e) => e.target.select() });
  const dlg = modal({
    title: 'Sharing is on',
    body: h('div.form',
      h('p.muted', s.link ? 'Send this link to the people you want to watch. It works in Chrome, Edge and Firefox on a computer, and in Chrome on Android.' : 'This link only works on this PC. ' + (note ? note : '')),
      h('div.copyrow', input, h('button.primary', { type: 'button', onclick: () => copy(link) }, icon('copy', 16), h('span', 'Copy'))),
      h('p.muted.small', `Up to ${s.max} ${s.max === 1 ? 'person' : 'people'} at once. ${left(s.expires)}. Manage or stop it any time in the Sharing tab.`)),
    actions: [h('button.primary', { type: 'button', onclick: () => dlg.close() }, 'Done')],
  });
  setTimeout(() => input.select(), 50);
}

// Top-bar chip, visible while anything is shared.
export const chip = h('button.chip.on.share-chip', { type: 'button', hidden: true, title: 'Open the Sharing tab' });
let timer = 0;
export async function chipPoll() {
  try {
    const { sessions } = await api.get('/api/share');
    const total = sessions.reduce((a, s) => a + s.viewers, 0);
    chip.hidden = !sessions.length;
    clear(chip).append(icon('share', 15), h('span', ` Sharing · ${total} watching`));
  } catch { /* server busy: keep as is */ }
}
export function startChip() { if (!timer) { timer = setInterval(chipPoll, 6000); } chipPoll(); }
