// Mini player: keeps a live channel playing when you leave Live TV for another tab, and hands the very same
// player back when you return, so the stream never stops or reconnects.
import { h, icon } from './ui.js';

let box = null, st = null, goTo = null;

export const setNavigator = (fn) => { goTo = fn; };

// Worth keeping alive? A live channel that is playing here, or being cast to a TV, or watched through a share.
export function shouldDock(p) {
  const m = p.media;
  if (!m || m.kind !== 'live') return false;
  if (p.cast) return true;
  if (p.share && !p.share.watching) return false; // shared but not playing here: nothing to show
  return !p.video.paused && !p.msg.classList.contains('show');
}

export function dock(player, src) {
  closeDock();
  const title = h('span.dock-title', player.media && player.media.title || 'Live TV');
  const play = h('button.dock-btn', { type: 'button', 'aria-label': 'Play or pause', onclick: () => player.toggle() });
  const mute = h('button.dock-btn', { type: 'button', 'aria-label': 'Mute', onclick: () => player.setMuted(!player.video.muted) });
  const sync = () => {
    play.replaceChildren(icon(player.video.paused ? 'play' : 'pause', 16));
    mute.replaceChildren(icon(player.video.muted || player.video.volume === 0 ? 'mute' : 'vol', 16));
  };
  ['play', 'pause', 'volumechange'].forEach((e) => player.video.addEventListener(e, sync));
  sync();
  const bar = h('div.dock-bar', title, h('span.grow'), play, mute,
    h('button.dock-btn', { type: 'button', 'aria-label': 'Back to Live TV', title: 'Back to Live TV', onclick: () => goTo && goTo('live') }, icon('tv', 16)),
    h('button.dock-btn', { type: 'button', 'aria-label': 'Close mini player', title: 'Close', onclick: () => closeDock() }, icon('x', 16)));
  box = h('div#dock', { role: 'region', 'aria-label': 'Mini player' }, bar);
  player.el.classList.add('docked');
  box.prepend(player.el); // moved in one step, so the video keeps playing
  document.body.append(box);
  st = { player, src, sync };
}

// Live TV asks for the docked player when it opens. The mini window is cleared right after the player has been
// moved into the page again (never before, or the browser would pause the video).
export function takeDocked(src) {
  if (!st) return null;
  if (st.src !== src) { closeDock(); return null; }
  const { player, sync } = st, old = box;
  ['play', 'pause', 'volumechange'].forEach((e) => player.video.removeEventListener(e, sync));
  player.el.classList.remove('docked');
  st = null; box = null;
  setTimeout(() => { if (!old.contains(player.el)) old.remove(); else old.hidden = true; }, 0);
  return player;
}

export function closeDock() {
  if (!st) return;
  const { player } = st, old = box;
  st = null; box = null;
  player.destroy();
  old.remove();
}

// The phone took over: the mini player goes, unless it still has a TV (destroying it would stop that TV) or a share,
// which carries on.
export function closeDockUnlessCasting() { if (st && !st.player.cast && !st.player.share) closeDock(); }

// Another player started (a movie, multiview…): the mini player makes room.
export function onOtherPlaying(p) { if (st && st.player !== p) closeDock(); }
