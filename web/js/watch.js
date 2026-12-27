// Full-screen watch overlay for movies and episodes, with resume and "next episode".
import { h, icon, toast } from './ui.js';
import { Player, pauseAll } from './player.js';
import { S, pushRecent, updateProgress, removeRecent } from './state.js';

let open = null;

// media: {type:'movie'|'series', id, ext, title, subtitle, resume, poster, seriesId, seriesName, queue?:[{i,x,t,season,num}], index?}
export function watch(media, onClose) {
  if (open) open.close();
  pauseAll();
  const src = S.active;
  let idx = media.index || 0;
  let cur = media;

  const player = new Player({
    onProgress: (pos, d) => { updateProgress(media.type, cur.recentId, pos, d); },
    onEnded: () => finish(),
    onNext: media.queue && media.queue.length > 1 ? () => next() : null,
  });
  const back = h('button.watch-back', { type: 'button', 'aria-label': 'Close player', onclick: () => close() }, icon('down', 20), h('span', 'Back'));
  const layer = h('div.watch', { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Player' }, player.el, back);
  player.el.classList.add('big');
  document.body.append(layer);
  document.body.classList.add('watching');

  function start(m) {
    cur = m;
    const entry = m.type === 'series'
      ? { type: 'series', id: m.seriesId, n: m.seriesName, l: m.poster, ep: { i: m.id, x: m.ext, t: m.title, season: m.season, num: m.num }, pos: m.resume || 0 }
      : { type: 'movie', id: m.id, n: m.title, l: m.poster, x: m.ext, pos: m.resume || 0 };
    m.recentId = m.type === 'series' ? m.seriesId : m.id;
    pushRecent(entry);
    player.play({ kind: 'vod', src, type: m.type, id: m.id, seriesId: m.seriesId, ext: m.ext, title: m.title, subtitle: m.subtitle || '', resume: m.resume || 0 });
    player.el.focus();
  }

  function epMedia(e, resume = 0) {
    const label = `S${e.season}·E${e.num}`;
    return { ...media, id: e.i, ext: e.x, season: e.season, num: e.num, title: e.t || label, subtitle: `${media.seriesName} · ${label}`, resume };
  }

  function next() {
    if (!media.queue || idx >= media.queue.length - 1) return false;
    idx++;
    start(epMedia(media.queue[idx]));
    return true;
  }

  function finish() {
    if (media.queue && next()) return;
    removeRecent(media.type, cur.recentId);
    toast('Finished');
    close();
  }

  const onKey = (e) => {
    if (/input|textarea|select/i.test(e.target.tagName)) return;
    const v = player.video;
    const k = e.key;
    if (k === 'Escape' && !document.fullscreenElement) { e.preventDefault(); close(); }
    else if (k === ' ' || k === 'k') { e.preventDefault(); player.toggle(); }
    else if (k === 'ArrowRight') { e.preventDefault(); player.skip(10); }
    else if (k === 'ArrowLeft') { e.preventDefault(); player.skip(-10); }
    else if (k === 'ArrowUp') { e.preventDefault(); v.volume = Math.min(1, v.volume + 0.05); }
    else if (k === 'ArrowDown') { e.preventDefault(); v.volume = Math.max(0, v.volume - 0.05); }
    else if (k === 'f') player.fullscreen();
    else if (k === 'm') player.setMuted(!v.muted);
    else if (k === 'a') player.cycleAspect();
    else if (k === 'n' && media.queue) next();
  };
  document.addEventListener('keydown', onKey);

  function close() {
    if (!open) return;
    const v = player.video;
    if (cur.recentId != null && isFinite(v.duration) && v.currentTime > 5) updateProgress(media.type, cur.recentId, v.currentTime, v.duration);
    document.removeEventListener('keydown', onKey);
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    player.destroy();
    layer.remove();
    document.body.classList.remove('watching');
    open = null;
    if (onClose) onClose();
  }

  open = { close };
  start(media.queue ? epMedia(media.queue[idx], media.resume) : media);
  return open;
}
export const closeWatch = () => open && open.close();
export const isWatching = () => !!open;
