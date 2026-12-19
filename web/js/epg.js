// Programme guide data (client side): cache + now/next lookup.
import * as api from './api.js';

const cache = new Map(); // `${src}|${id}` -> {at, list: [[start,end,title,desc]]}
export const info = { state: 'unknown', count: 0, error: null };
const FRESH = 10 * 60 * 1000;
const waiters = new Set();

export const onUpdate = (fn) => { waiters.add(fn); return () => waiters.delete(fn); };
const notify = () => waiters.forEach((fn) => fn());

let retry = null;

// Loads programmes for the given epg ids (or channel names). Resolves to true when new data arrived.
export async function load(src, ids, { from, to, withDesc = false } = {}) {
  const need = [...new Set(ids.filter(Boolean))].filter((id) => {
    const c = cache.get(src + '|' + id);
    return !c || Date.now() - c.at > FRESH || (withDesc && !c.desc);
  });
  if (!need.length) return false;
  const now = Date.now();
  let r;
  try {
    r = await api.get('/api/epg?' + api.q({ src, ids: need.join('|'), from: from || now - 3 * 3600000, to: to || now + 24 * 3600000, desc: withDesc ? 1 : '' }));
  } catch (e) { info.state = 'error'; info.error = e.message; notify(); return false; }
  const was = info.state;
  info.state = r.state; info.count = r.count; info.error = r.error;
  if (r.state === 'loading') {
    clearTimeout(retry);
    retry = setTimeout(() => { load(src, ids, { from, to, withDesc }); }, 3000);
    // Tell the screens once. Telling them on every answer made the channel list redraw itself over and over (it looks like
    // flashing) for as long as the guide takes to load, and that redraw asked for the guide again at once.
    if (was !== 'loading') notify();
    return false;
  }
  const t = Date.now();
  for (const id of need) cache.set(src + '|' + id, { at: t, list: r.ch[id] || [], desc: withDesc });
  notify();
  return true;
}

export const programmes = (src, id) => { const c = cache.get(src + '|' + id); return c ? c.list : null; };

export function nowNext(src, id, t = Date.now()) {
  const list = programmes(src, id);
  if (!list || !list.length) return null;
  const i = list.findIndex((p) => p[0] <= t && p[1] > t);
  if (i < 0) return { now: null, next: list.find((p) => p[0] > t) || null };
  return { now: list[i], next: list[i + 1] || null };
}

export const progress = (p, t = Date.now()) => (p ? Math.max(0, Math.min(1, (t - p[0]) / (p[1] - p[0]))) : 0);
export function reset() { cache.clear(); info.state = 'unknown'; }
