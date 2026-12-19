// Shared pieces used by several views.
import { h, icon, modal, toast, confirmBox } from './ui.js';
import * as api from './api.js';
import { S, setUnlocked } from './state.js';

// Channel / poster image with a lettered fallback when the picture is missing or broken.
export function logo(url, name, cls = '') {
  const letter = (String(name || '?').replace(/^[^\p{L}\p{N}]+/u, '')[0] || '?').toUpperCase();
  const box = h('div.logo', { class: cls }, h('span', letter));
  if (url && /^https?:\/\//i.test(url)) {
    const img = h('img', { loading: 'lazy', decoding: 'async', alt: '', referrerpolicy: 'no-referrer' });
    img.onload = () => box.classList.add('has-img');
    img.onerror = () => img.remove();
    img.src = url;
    box.append(img);
  }
  return box;
}

// Asks for the parental PIN. Resolves true when it is correct.
export function askPin(reason = 'Enter your PIN to continue') {
  return new Promise((resolve) => {
    let done = false;
    const fin = (v) => { if (!done) { done = true; resolve(v); } };
    const err = h('div.form-error', { role: 'alert' });
    const input = h('input.pin-input', { type: 'password', inputmode: 'numeric', maxlength: 4, autocomplete: 'off', 'aria-label': 'PIN', placeholder: '••••' });
    const submit = async () => {
      if (!/^\d{4}$/.test(input.value)) { err.textContent = 'Enter your 4-digit PIN.'; return; }
      try {
        await api.post('/api/pin', { action: 'verify', pin: input.value });
        setUnlocked(true);
        fin(true);
        m.close();
      } catch (e) { err.textContent = e.message; input.value = ''; input.focus(); }
    };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
    const m = modal({
      title: 'Parental control', onclose: () => fin(false),
      body: h('div', h('p.muted', reason), input, err),
      actions: [h('button', { type: 'button', onclick: () => m.close() }, 'Cancel'), h('button.primary', { type: 'button', onclick: submit }, 'Unlock')],
    });
  });
}

// ---- recordings
const jobs = new Map(); // `${src}:${channel}` -> job id
export const isRecording = (key) => jobs.has(key);
export async function toggleRecord(item) {
  const key = S.active + ':' + item.i;
  try {
    if (jobs.has(key)) {
      await api.post('/api/rec/stop', { id: jobs.get(key) });
      jobs.delete(key);
      toast('Recording saved. Find it under Recordings.');
      return false;
    }
    const j = await api.post('/api/rec/start', { src: S.active, id: item.i, name: item.n });
    jobs.set(key, j.id);
    toast('Recording started: ' + item.n);
    return true;
  } catch (e) { toast('Could not record: ' + e.message, 'error'); return false; }
}

// ---- empty / error states
export function emptyState(title, text, action) {
  return h('div.empty', icon('info', 28), h('h3', title), text ? h('p.muted', text) : null, action || null);
}
export function errorState(err, retry) {
  return emptyState('Something went wrong', err.message || String(err), retry ? h('button.primary', { type: 'button', onclick: retry }, 'Try again') : null);
}
export function loadingState(text = 'Loading…') { return h('div.empty', h('div.spinner'), h('p.muted', text)); }
export { confirmBox };
