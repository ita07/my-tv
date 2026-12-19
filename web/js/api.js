// Talks to the local My TV server.
let token_ = '';

export const token = () => token_;

export async function boot() {
  const r = await fetch('/api/boot');
  const j = await r.json();
  token_ = j.token;
  return j;
}

async function call(path, opts = {}) {
  const headers = { 'x-token': token_, ...(opts.headers || {}) };
  if (opts.json !== undefined) { headers['content-type'] = 'application/json'; opts = { ...opts, body: JSON.stringify(opts.json) }; }
  const r = await fetch(path, { ...opts, headers });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || 'The server answered HTTP ' + r.status), { status: r.status });
  return j;
}

export const get = (p) => call(p);
export const post = (p, json) => call(p, { method: 'POST', json });
export const put = (p, json) => call(p, { method: 'PUT', json });
export const patch = (p, json) => call(p, { method: 'PATCH', json });
export const del = (p) => call(p, { method: 'DELETE' });
export const upload = (p, text) => call(p, { method: 'POST', body: text, headers: { 'content-type': 'text/plain' } });

export const q = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v != null && v !== '')).toString();

export function streamUrl(src, type, id, { fmt, ext } = {}) {
  return `/s/${src}/${type}/${encodeURIComponent(id)}?` + q({ t: token_, fmt, ext });
}
export const recUrl = (file) => `/rec/${encodeURIComponent(file)}?t=${token_}`;

// Catalog cache (per source+type), shared by all views.
const cache = new Map();
export function catalog(src, type, refresh = false) {
  const k = src + ':' + type;
  if (!refresh && cache.has(k)) return cache.get(k);
  const p = get('/api/catalog?' + q({ src, type })).then((d) => {
    d.byId = new Map(d.items.map((x) => [String(x.i), x]));
    d.catName = new Map(d.cats.map((c) => [c.id, c.n]));
    return d;
  });
  cache.set(k, p);
  p.catch(() => cache.delete(k));
  return p;
}
export function dropCatalogs(src) { for (const k of [...cache.keys()]) if (!src || k.startsWith(src + ':')) cache.delete(k); }
