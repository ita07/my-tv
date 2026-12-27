// The phone remote on this PC: its switch, the QR code and address the phone opens, and what the PC does when the
// phone starts something.
import { h, icon, toast, modal, clear, confirmBox } from './ui.js';
import * as api from './api.js';
import { copy } from './share.js';
import { yieldToPhone } from './player.js';
import { closeDockUnlessCasting } from './dock.js';
import { S, pushRecent, recents, updateProgress } from './state.js';

const address = (url) => h('div.copyrow',
  h('input', { type: 'text', readonly: true, value: url, 'aria-label': 'Phone remote address', onfocus: (e) => e.target.select() }),
  h('button', { type: 'button', onclick: () => copy(url, 'Address copied') }, icon('copy', 16), h('span', 'Copy')));

export function remoteSection() {
  let on = false;
  const toggle = h('button', { type: 'button', disabled: true, onclick: () => send(api.post('/api/remote', { on: !on })) }, 'Turn on');
  const err = h('div.form-error', { role: 'alert' });
  const shown = h('div.remote-on');

  async function forget() {
    if (!(await confirmBox('Forget all phones', 'Every phone will have to scan the new code to use the remote again.', 'Forget', true))) return;
    if (await send(api.post('/api/remote/reset'))) toast('All phones forgotten');
  }

  function draw(r) {
    on = r.on;
    remoteSwitched(on);
    toggle.textContent = on ? 'Turn off' : 'Turn on';
    toggle.classList.toggle('primary', !on);
    err.textContent = r.error || '';
    clear(shown);
    if (!on) return;
    if (r.url) {
      shown.append(
        h('img.remote-qr', { src: 'data:image/svg+xml,' + encodeURIComponent(r.qr), alt: 'QR code to scan with your phone' }),
        address(r.url),
        h('details', h('summary', 'Phone can’t open it?'), r.others.map(address), h('p.muted.small', 'Set your Windows network to Private.')));
    }
    shown.append(h('button.danger', { type: 'button', onclick: forget }, 'Forget all phones'));
  }

  async function send(request) {
    // Disabling the button and redrawing below it both drop the focus, which in the dialog would leave the keyboard
    // working on the page behind. Only for the keyboard: after a mouse click a focus ring would appear from nowhere.
    const held = !!el.querySelector(':focus-visible');
    toggle.disabled = true;
    let ok = true;
    try { draw(await request); } catch (e) {
      ok = false;
      // A change can take effect even when saving it fails, so show what is true now.
      await api.get('/api/remote').then(draw, () => {});
      err.textContent = e.message;
    }
    toggle.disabled = false;
    if (held && !el.contains(document.activeElement)) toggle.focus();
    return ok;
  }

  const el = h('section.card-box.remote',
    h('h2', 'Phone remote'),
    h('p.muted', 'Use your phone as a remote for the TV you cast to. The phone and this PC must be on the same network.'),
    toggle, err, shown);
  send(api.get('/api/remote'));
  return el;
}

export function remoteDialog() {
  modal({ title: 'Phone remote', body: remoteSection() });
}

// ---- what the phone starts
// Only this page can let go of its own playback, and only it writes "Continue watching". So it asks what is being cast
// while the remote is on, or while something the phone started is still running.

export const tvChips = h('div.tv-chips'); // in the top bar, one for each thing the phone has on a TV
const running = new Map(); // key -> {chip, timer} of the phone's casts that have not ended
const taken = new Set(); // keys the players have made way for: each only once
let remoteOn = false, timer = 0, asked = 0;

export async function startTvRemote() {
  try { remoteOn = (await api.get('/api/remote')).on; } catch { /* Settings says what is wrong */ }
  askNow(); // also with the remote off, once: something from the phone may still be running
}

export function remoteSwitched(on) {
  remoteOn = on;
  if (on) askNow();
}

async function askNow() {
  clearTimeout(timer);
  const my = ++asked;
  let casts = null;
  try { casts = (await api.get('/api/cast/now')).casts.filter((c) => c.phone); } catch { /* ask again */ }
  if (my !== asked) return; // asked again meanwhile: that answer counts
  if (casts) {
    const keys = new Set(casts.map((c) => c.key));
    for (const [key, r] of running) if (!keys.has(key)) { clearTimeout(r.timer); r.chip.remove(); running.delete(key); }
    for (const c of casts) if (!running.has(c.key)) follow(c);
  }
  if (remoteOn || running.size) timer = setTimeout(askNow, 3000);
}

// A series has one entry. Another of its episodes may have been played here meanwhile: the TV's place is not its place.
function sameEpisode(entry) {
  if (!entry.ep) return true;
  const saved = recents().find((r) => r.type === entry.type && String(r.id) === String(entry.id));
  return String(saved?.ep?.i) === String(entry.ep.i);
}

function follow(cast) {
  if (!taken.has(cast.key)) {
    taken.add(cast.key);
    yieldToPhone(cast.device, `Playing on ${cast.name} from your phone`);
    closeDockUnlessCasting(); // only after the players have let go of that TV
    if (cast.recent && cast.src === S.active) pushRecent(cast.recent);
  }

  const text = `On ${cast.name}: ${cast.title}, from your phone`;
  const stop = async () => {
    try { await api.post('/api/cast/control', { device: cast.device, action: 'stop', cast: cast.key }); } catch (e) { toast(e.message, 'error'); }
    askNow();
  };
  const r = { timer: 0, chip: h('div.chip.on.tv-chip', icon('cast', 15), h('span', { title: text }, text), h('button', { type: 'button', onclick: stop }, 'Stop')) };
  running.set(cast.key, r);
  tvChips.append(r.chip);

  // Keeps the place in a film. The question is also what counts the TV's "stopped" answers, so it is asked for live
  // channels too: without it their cast would never end.
  const ask = async () => {
    let s = null;
    try { s = await api.get('/api/cast/status?device=' + cast.device); } catch { /* ask again */ }
    if (running.get(cast.key) !== r) return;
    const e = cast.recent;
    // The entry is in the playlist it was sent from, which may no longer be the one shown here.
    if (e && s && s.cast === cast.key && s.position > 0 && cast.src === S.active && sameEpisode(e)) updateProgress(e.type, e.id, s.position, s.duration);
    r.timer = setTimeout(ask, 5000);
  };
  r.timer = setTimeout(ask, 5000);
}
