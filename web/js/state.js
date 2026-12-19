// App state: sources, favorites, recents, locked categories and preferences. User data is saved on the server.
import * as api from './api.js';
import { debounce } from './ui.js';

export const DEFAULT_PREFS = { liveFormat: 'auto', aspect: 'fit', volume: 1, muted: false, startView: 'live', subSize: 100, hideAdult: false };

export const S = {
  sources: [],
  active: null,
  pinSet: false,
  unlocked: false,
  user: { fav: {}, recents: {}, locked: {}, prefs: { ...DEFAULT_PREFS }, lastLive: {} },
};

const listeners = new Map();
export const on = (ev, fn) => { if (!listeners.has(ev)) listeners.set(ev, new Set()); listeners.get(ev).add(fn); return () => listeners.get(ev).delete(fn); };
export const emit = (ev, d) => (listeners.get(ev) || []).forEach((fn) => fn(d));

export async function loadAll() {
  const [src, user, pin] = await Promise.all([api.get('/api/sources'), api.get('/api/state'), api.get('/api/pin')]);
  S.sources = src.sources;
  S.active = src.sources.find((s) => s.id === src.active) ? src.active : (src.sources[0] && src.sources[0].id) || null;
  S.pinSet = pin.set;
  S.user = { fav: {}, recents: {}, locked: {}, lastLive: {}, ...user, prefs: { ...DEFAULT_PREFS, ...(user.prefs || {}) } };
}

const flush = debounce(() => api.put('/api/state', S.user).catch(() => {}), 600);
export const save = () => flush();
window.addEventListener('pagehide', () => { try { navigator.sendBeacon('/api/state?' + new URLSearchParams({ t: api.token() }), new Blob([JSON.stringify(S.user)], { type: 'application/json' })); } catch { /* ignore */ } });

export const src = () => S.sources.find((s) => s.id === S.active) || null;
export const prefs = () => S.user.prefs;
export function setPref(k, v) { S.user.prefs[k] = v; save(); emit('prefs', k); }

// ---- favorites
const favSet = (type) => {
  const m = (S.user.fav[S.active] ||= {});
  return (m[type] ||= []);
};
export const isFav = (type, id) => favSet(type).includes(String(id));
export function toggleFav(type, id) {
  const l = favSet(type), k = String(id), i = l.indexOf(k);
  if (i >= 0) l.splice(i, 1); else l.unshift(k);
  save();
  emit('fav', { type, id: k, on: i < 0 });
  return i < 0;
}
export const favIds = (type) => [...favSet(type)];

// ---- recents (continue watching)
const recList = () => (S.user.recents[S.active] ||= []);
export const recents = () => [...recList()];
// entry: {type, id, n, l, pos, dur, x, ep?:{i,x,t,season,num}}
export function pushRecent(entry) {
  const l = recList();
  const k = entry.type + ':' + entry.id;
  const i = l.findIndex((r) => r.type + ':' + r.id === k);
  const prev = i >= 0 ? l.splice(i, 1)[0] : {};
  l.unshift({ ...prev, ...entry, at: Date.now() });
  if (l.length > 60) l.length = 60;
  save();
  emit('recents');
}
export function updateProgress(type, id, pos, dur) {
  const e = recList().find((r) => r.type === type && String(r.id) === String(id));
  if (!e) return;
  e.pos = Math.floor(pos);
  e.dur = Math.floor(dur || e.dur || 0);
  e.at = Date.now();
  save();
}
export function removeRecent(type, id) {
  const l = recList();
  const i = l.findIndex((r) => r.type === type && String(r.id) === String(id));
  if (i >= 0) l.splice(i, 1);
  save();
  emit('recents');
}
export function clearRecents() { S.user.recents[S.active] = []; save(); emit('recents'); }

// ---- parental lock (categories are hidden until the PIN is entered)
const lockSet = () => (S.user.locked[S.active] ||= []);
export const isLockedCat = (type, cat) => S.pinSet && lockSet().includes(type + ':' + cat);
export const hidden = (type, cat) => isLockedCat(type, cat) && !S.unlocked;
export function setCatLock(type, cat, on) {
  const l = lockSet(), k = type + ':' + cat, i = l.indexOf(k);
  if (on && i < 0) l.push(k);
  if (!on && i >= 0) l.splice(i, 1);
  save();
  emit('lock');
}
export function setUnlocked(v) { S.unlocked = v; emit('lock'); }
export const lockedCount = () => lockSet().length;
