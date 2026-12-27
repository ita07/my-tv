// Video player: HLS (hls.js), MPEG-TS (mpegts.js) or native playback, with custom controls.
import { h, icon, toast, dur, $, clear, modal, enterFullscreen } from './ui.js';
import * as api from './api.js';
import { shareDialog } from './share.js';
import { remoteDialog } from './tvremote.js';
import { onOtherPlaying } from './dock.js';
import { prefs, setPref, src as activeSource } from './state.js';

const ASPECTS = [['fit', 'Fit'], ['fill', 'Fill'], ['stretch', 'Stretch']];
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const players = new Set();

// One sleep timer for the whole app.
export const sleep = {
  at: 0, timer: null,
  set(min) {
    clearTimeout(this.timer);
    this.at = min ? Date.now() + min * 60000 : 0;
    if (min) {
      this.timer = setTimeout(() => {
        this.at = 0;
        players.forEach((p) => p.video.pause());
        toast('Sleep timer: playback paused');
      }, min * 60000);
      toast(`Sleep timer set for ${min} minutes`);
    } else toast('Sleep timer off');
  },
};

export const pauseAll = () => players.forEach((p) => p.video.pause());
// The phone remote has started something on this TV: see `yieldTo`.
export const yieldToPhone = (device, note) => players.forEach((p) => p.yieldTo(device, note));

function srtToVtt(t) {
  if (/^\uFEFF?WEBVTT/.test(t)) return t;
  return 'WEBVTT\n\n' + t.replace(/\r+/g, '').replace(/(\d\d:\d\d:\d\d),(\d{3})/g, '$1.$2');
}
async function readSubtitle(file) {
  const buf = await file.arrayBuffer();
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch {
    return new TextDecoder((navigator.language || '').startsWith('el') ? 'windows-1253' : 'windows-1252').decode(buf);
  }
}

const hlsMessage = (d) => {
  const code = d.response && d.response.code;
  if (code === 502 || code === 404 || code === 403 || code === 401) return 'The provider refused or could not deliver this stream.';
  if (d.details === 'manifestLoadTimeOut') return 'The provider took too long to answer.';
  if (d.type === 'networkError') return 'The connection to the stream was lost.';
  if (d.type === 'mediaError') return 'This stream uses a format the browser cannot decode.';
  return 'The stream could not be played.';
};

export class Player {
  constructor({ compact = false, onFav, onRecord, onEnded, onProgress, onNext } = {}) {
    this.opts = { compact, onFav, onRecord, onEnded, onProgress, onNext };
    this.retries = 0;
    this.ext = [];
    this.build();
    players.add(this);
  }

  build() {
    const o = this.opts;
    const v = this.video = h('video', { playsinline: true, preload: 'auto' });
    v.volume = prefs().volume;
    v.muted = prefs().muted;
    this.applyAspect();

    this.msg = h('div.p-msg');
    this.spin = h('div.p-spin', { hidden: true }, h('div.spinner'));
    this.title = h('div.p-title');
    this.subtitle = h('div.p-sub');
    this.favBtn = o.onFav ? h('button.pbtn', { type: 'button', 'aria-label': 'Favorite', onclick: () => o.onFav() }, icon('heart', 20)) : null;
    this.top = h('div.p-top', h('div.p-titles', this.title, this.subtitle), this.favBtn);

    this.seek = h('input.p-seek', { type: 'range', min: 0, max: 1000, value: 0, 'aria-label': 'Seek' });
    this.playBtn = h('button.pbtn', { type: 'button', 'aria-label': 'Play or pause', onclick: () => this.toggle() }, icon('play', 22));
    this.time = h('span.p-time');
    this.liveBadge = h('span.p-live', 'LIVE');
    this.muteBtn = h('button.pbtn', { type: 'button', 'aria-label': 'Mute', onclick: () => this.setMuted(!v.muted) }, icon('vol'));
    this.vol = h('input.p-vol', { type: 'range', min: 0, max: 100, value: Math.round(v.volume * 100), 'aria-label': 'Volume' });
    this.vol.addEventListener('input', () => { v.volume = this.vol.value / 100; v.muted = false; });
    this.recBtn = o.onRecord ? h('button.pbtn', { type: 'button', 'aria-label': 'Record', title: 'Record this channel', onclick: () => o.onRecord() }, icon('rec', 20)) : null;
    this.back10 = h('button.pbtn.vod-only', { type: 'button', 'aria-label': 'Back 10 seconds', onclick: () => this.skip(-10) }, icon('back10'));
    this.fwd10 = h('button.pbtn.vod-only', { type: 'button', 'aria-label': 'Forward 10 seconds', onclick: () => this.skip(10) }, icon('fwd10'));
    this.nextBtn = o.onNext ? h('button.pbtn.vod-only', { type: 'button', 'aria-label': 'Next episode', title: 'Next episode', onclick: () => o.onNext() }, icon('next', 20)) : null;
    const mk = (ic, label, fn) => h('button.pbtn', { type: 'button', 'aria-label': label, title: label, onclick: fn }, icon(ic, 20));
    this.speedBtn = h('button.pbtn.vod-only', { type: 'button', 'aria-label': 'Speed', title: 'Speed', onclick: (e) => this.speedMenu(e.currentTarget) }, icon('speed', 20));
    const tracksBtn = mk('cc', 'Audio and subtitles', (e) => this.tracksMenu(e.currentTarget));
    const aspectBtn = mk('aspect', 'Picture size', () => this.cycleAspect());
    const sleepBtn = mk('clock', 'Sleep timer', (e) => this.sleepMenu(e.currentTarget));
    const shareBtn = o.compact ? null : mk('share', 'Share with people', () => this.shareMenu());
    const castBtn = o.compact ? null : mk('cast', 'Cast to TV', (e) => this.castMenu(e.currentTarget));
    const pipBtn = mk('pip', 'Picture in picture', () => this.pip());
    const fsBtn = mk('full', 'Fullscreen', () => this.fullscreen());

    this.controls = h('div.p-controls',
      this.seek,
      h('div.p-row',
        this.playBtn, this.back10, this.fwd10, this.nextBtn, this.liveBadge, this.time,
        h('span.grow'),
        this.muteBtn, this.vol, this.recBtn, this.speedBtn, tracksBtn, aspectBtn, sleepBtn, shareBtn, castBtn, pipBtn, fsBtn));

    this.castBanner = h('div.p-cast', { hidden: true });
    this.el = h('div.player', { tabindex: -1, class: o.compact ? 'compact' : '' }, v, this.spin, this.msg, this.castBanner, this.top, this.controls);
    this.el.classList.add('is-live');

    // Events
    v.addEventListener('playing', () => { onOtherPlaying(this); clearTimeout(this.stallTimer); this.spin.hidden = true; this.msg.classList.remove('show'); this.syncPlay(); });
    v.addEventListener('waiting', () => {
      this.spin.hidden = false;
      // A live channel that stays frozen for a moment counts as a stall (see onStall).
      clearTimeout(this.stallTimer);
      if (this.started && !v.seeking && this.media && this.media.kind === 'live') this.stallTimer = setTimeout(() => this.onStall(), 1500);
    });
    v.addEventListener('pause', () => this.syncPlay());
    v.addEventListener('play', () => this.syncPlay());
    v.addEventListener('ended', () => o.onEnded && o.onEnded());
    v.addEventListener('volumechange', () => {
      this.vol.value = v.muted ? 0 : Math.round(v.volume * 100);
      this.muteBtn.replaceChildren(icon(v.muted || v.volume === 0 ? 'mute' : 'vol'));
      if (!this.opts.compact) { prefs().volume = v.volume; prefs().muted = v.muted; setPref('volume', v.volume); setPref('muted', v.muted); }
    });
    v.addEventListener('timeupdate', () => this.tick());
    v.addEventListener('click', () => { if (!this.opts.compact) this.toggle(); });
    v.addEventListener('dblclick', () => { if (!this.opts.compact) this.fullscreen(); });
    this.seek.addEventListener('input', () => { if (isFinite(v.duration)) v.currentTime = (this.seek.value / 1000) * v.duration; });

    // Auto-hiding controls
    let t;
    const wake = () => { this.el.classList.remove('idle'); clearTimeout(t); t = setTimeout(() => { if (!v.paused && !this.menuOpen) this.el.classList.add('idle'); }, 3200); };
    this.el.addEventListener('mousemove', wake);
    this.el.addEventListener('focusin', wake);
    this.el.addEventListener('mouseleave', () => { if (!v.paused && !this.menuOpen) this.el.classList.add('idle'); });
    wake();
    this.syncPlay();
  }

  // ------------------------------------------------------------ playback
  async play(m) {
    if (this.share) { this.share = null; clearInterval(this.shareTimer); this.drawShare(); } // zapping leaves the share running in the background
    this.teardown();
    if (this.media !== m) this.stalls = [];
    this.started = false;
    clearTimeout(this.stallTimer);
    this.media = m;
    this.opts.onProgress && (this.lastProg = 0);
    this.el.classList.toggle('is-live', m.kind === 'live');
    this.el.classList.toggle('is-vod', m.kind !== 'live');
    this.title.textContent = m.title || '';
    this.subtitle.textContent = m.subtitle || '';
    this.msg.classList.remove('show');
    this.spin.hidden = false;
    this.ext = [];
    this.setFav(!!m.fav);
    if (this.cast && m.kind !== 'rec') { this.spin.hidden = true; return this.castSend(m, m.resume || 0); }
    try {
      if (m.kind === 'live') await this.playLive(m);
      else if (m.kind === 'rec') await this.attempt('ts', api.recUrl(m.file), false);
      else await this.playVod(m);
      this.retries = 0;
    } catch (err) {
      if (this.media === m) this.fail(err.message || 'The stream could not be played.');
    }
  }

  async playLive(m) {
    const s = activeSource();
    let order;
    const mode = prefs().liveFormat;
    const pref = (prefs().chFmt || {})[m.src + '|' + m.id];
    if (s.kind === 'xtream') order = mode === 'ts' ? ['ts'] : mode === 'hls' ? ['hls'] : pref === 'ts' ? ['ts', 'hls'] : ['hls', 'ts'];
    else {
      const { url } = await api.get('/api/link?' + api.q({ src: m.src, type: 'live', id: m.id }));
      order = [/\.m3u8?($|\?)/i.test(url) ? 'hls' : 'ts'];
    }
    let last;
    for (const kind of order) {
      if (this.media !== m) return;
      try { await this.attempt(kind, api.streamUrl(m.src, 'live', m.id, { fmt: kind === 'ts' ? 'ts' : 'm3u8' }), true); this.mode = kind; this.started = true; return; } catch (e) { last = e; this.teardownEngine(); }
    }
    throw last || new Error('The channel could not be played.');
  }

  async playVod(m) {
    const url = api.streamUrl(m.src, m.type, m.id, { ext: m.ext });
    const v = this.video;
    if (m.ext === 'm3u8') return this.attempt('hls', url, false);
    return new Promise((resolve, reject) => {
      let done = false;
      const ok = () => { if (done) return; done = true; if (m.resume > 20 && m.resume < (v.duration || 1e9) - 30) v.currentTime = m.resume; resolve(); };
      v.addEventListener('loadedmetadata', ok, { once: true });
      v.onerror = () => {
        if (done) return;
        done = true;
        const c = v.error && v.error.code;
        reject(new Error(c === 4 ? 'This browser cannot play this file format (often MKV or HEVC). Use the link button to open it in VLC.' : 'The video could not be loaded.'));
      };
      v.src = url;
      v.play().catch(() => {});
    });
  }

  // Starts an engine and resolves when playback begins (or rejects on a fatal error/timeout).
  attempt(kind, url, live) {
    const v = this.video;
    return new Promise((resolve, reject) => {
      let settled = false, timer;
      const ok = () => { if (settled) return; settled = true; clearTimeout(timer); v.removeEventListener('playing', ok); resolve(); };
      const bad = (msg) => {
        clearTimeout(timer);
        if (!settled) { settled = true; v.removeEventListener('playing', ok); reject(new Error(msg)); return; }
        this.runtimeError(msg);
      };
      v.addEventListener('playing', ok);
      timer = setTimeout(() => bad('The stream did not start in time.'), 18000);
      if (kind === 'hls') this.startHls(url, bad); else this.startTs(url, bad, live);
      v.play().catch(() => { /* needs a click; the play button handles it */ });
    });
  }

  startHls(url, bad) {
    const v = this.video;
    if (!window.Hls || !window.Hls.isSupported()) {
      if (v.canPlayType('application/vnd.apple.mpegurl')) { v.src = url; return; }
      return bad('This browser cannot play HLS streams.');
    }
    const hls = new window.Hls({ maxBufferLength: 30, liveSyncDurationCount: 3, manifestLoadingMaxRetry: 2, levelLoadingMaxRetry: 3, fragLoadingMaxRetry: 4, enableWorker: true });
    let recovered = 0;
    hls.on(window.Hls.Events.ERROR, (e, d) => {
      if (!d.fatal) return;
      if (d.type === window.Hls.ErrorTypes.MEDIA_ERROR && recovered++ < 2) { hls.recoverMediaError(); return; }
      bad(hlsMessage(d));
    });
    hls.loadSource(url);
    hls.attachMedia(v);
    this.hls = hls;
  }

  startTs(url, bad, live) {
    const v = this.video;
    const M = window.mpegts;
    if (!M || !M.getFeatureList().mseLivePlayback) { v.src = url; return; }
    // mpegts.js fetches in a worker, which cannot resolve a relative address.
    const p = M.createPlayer({ type: 'mpegts', isLive: live, url: new URL(url, location.href).href }, {
      enableWorker: true, enableStashBuffer: false, autoCleanupSourceBuffer: true,
      liveBufferLatencyChasing: !!live, liveBufferLatencyMaxLatency: 8, liveBufferLatencyMinRemain: 2,
    });
    p.attachMediaElement(v);
    p.on(M.Events.ERROR, (type, detail, info) => bad(type === M.ErrorTypes.NETWORK_ERROR ? 'The connection to the stream was lost.' + (info && info.code ? ` (HTTP ${info.code})` : '') : 'This stream could not be decoded.'));
    p.load();
    this.mpegts = p;
  }

  // Auto-fix for a stuttering live channel: 3 freezes within 90 seconds on a provider login in
  // "Automatic" mode switch that channel to the other stream format, and the choice is remembered.
  onStall() {
    const m = this.media;
    if (!m || m.kind !== 'live' || !this.started || this.video.paused || this.cast) return;
    const now = Date.now();
    this.stalls = (this.stalls || []).filter((t) => now - t < 90000);
    this.stalls.push(now);
    const s = activeSource();
    if (this.stalls.length < 3 || this.switchedFor === m || prefs().liveFormat !== 'auto' || !s || s.kind !== 'xtream') return;
    this.switchedFor = m;
    this.stalls = [];
    const next = this.mode === 'ts' ? 'hls' : 'ts';
    const map = { ...(prefs().chFmt || {}) };
    const keys = Object.keys(map);
    if (keys.length > 300) delete map[keys[0]];
    map[m.src + '|' + m.id] = next;
    setPref('chFmt', map);
    if (!this.opts.compact) toast('This channel kept buffering, so it was switched to ' + (next === 'ts' ? 'MPEG-TS' : 'HLS') + '.');
    this.play(m);
  }

  runtimeError(msg) {
    const m = this.media;
    if (this.share) return this.fail(msg);
    if (!m || m.kind !== 'live' || this.retries >= 3) return this.fail(msg);
    this.retries++;
    this.spin.hidden = false;
    this.title.dataset.note = 'Reconnecting…';
    setTimeout(() => { if (this.media === m) this.play(m); }, 1500 * this.retries);
  }

  fail(text) {
    this.spin.hidden = true;
    const m = this.media || {};
    clear(this.msg).append(
      h('div.p-msg-box',
        icon('info', 28),
        h('p', text),
        h('div.p-msg-actions',
          h('button.primary', { type: 'button', onclick: () => { this.retries = 0; this.play(m); } }, 'Try again'),
          activeSource() && activeSource().kind === 'xtream' && m.kind === 'live'
            ? h('button', { type: 'button', onclick: () => { setPref('liveFormat', this.mode === 'ts' ? 'hls' : 'ts'); this.play(m); } }, 'Try the other format') : null,
          m.src ? h('button', { type: 'button', onclick: () => this.copyLink() }, 'Copy link') : null)));
    this.msg.classList.add('show');
  }

  // A note in the picture's place; it goes when something is played.
  notice(text) {
    this.el.classList.remove('idle'); // so that a film's Back button is there
    clear(this.msg).append(h('div.p-msg-box', icon('info', 28), h('p', text)));
    this.msg.classList.add('show');
  }

  // Nothing here may go on using the provider connection the TV now needs, or behave as if it still had that TV.
  // Recordings, shares and casts to other TVs carry on.
  yieldTo(device, note) {
    const m = this.media, v = this.video;
    if (this.cast) {
      const c = this.cast;
      if (c.dev !== device) return;
      // What is still on its way from here may be what the TV ends up with: `castSend` looks once it is there.
      if (c.sending === c.seq) { c.yielded = note; return; }
      this.releaseCast();
    } else {
      if (!m || m.kind === 'rec' || this.share) return;
      // As closing a film does: keep the place reached.
      if (this.opts.onProgress && v.currentTime > 5 && isFinite(v.duration)) this.opts.onProgress(v.currentTime, v.duration);
      this.stop();
    }
    this.notice(note);
  }

  async copyLink() {
    const m = this.media;
    try {
      const { url } = await api.get('/api/link?' + api.q({ src: m.src, type: m.type || 'live', id: m.id, ext: m.ext }));
      await navigator.clipboard.writeText(url);
      toast('Link copied. Paste it into VLC (Media > Open Network Stream).');
    } catch (e) { toast('Could not copy the link: ' + e.message, 'error'); }
  }

  teardownEngine() {
    if (this.hls) { try { this.hls.destroy(); } catch { /* ignore */ } this.hls = null; }
    if (this.mpegts) { try { this.mpegts.destroy(); } catch { /* ignore */ } this.mpegts = null; }
    this.video.onerror = null;
  }
  teardown() {
    this.teardownEngine();
    const v = this.video;
    v.pause();
    v.removeAttribute('src');
    for (const t of [...v.querySelectorAll('track')]) { URL.revokeObjectURL(t.src); t.remove(); }
    v.load();
  }
  stop() {
    this.media = null;
    this.closeMenu();
    this.teardown();
    this.spin.hidden = true;
    this.msg.classList.remove('show');
    this.time.textContent = ''; this.title.textContent = ''; this.subtitle.textContent = '';
    // Emptying the video drops its "pause" event, so the controls are reset by hand.
    this.seek.value = 0;
    this.syncPlay();
  }
  destroy() { clearInterval(this.shareTimer); clearTimeout(this.castTimer); if (this.cast) { this.castControl('stop'); this.cast = null; } this.stop(); players.delete(this); this.el.remove(); }

  // ------------------------------------------------------------ controls
  toggle() { const v = this.video; if (v.paused) v.play().catch(() => {}); else v.pause(); }
  skip(s) { const v = this.video; if (isFinite(v.duration)) v.currentTime = Math.max(0, Math.min(v.duration, v.currentTime + s)); }
  setMuted(m) { this.video.muted = m; }
  syncPlay() { this.playBtn.replaceChildren(icon(this.video.paused ? 'play' : 'pause', 22)); this.el.classList.toggle('paused', this.video.paused); }
  setFav(on) { if (this.favBtn) { this.favBtn.classList.toggle('on', !!on); this.favBtn.setAttribute('aria-pressed', !!on); } }
  setRecording(on) { if (this.recBtn) this.recBtn.classList.toggle('on', !!on); }
  fullscreen() { if (document.fullscreenElement) document.exitFullscreen(); else enterFullscreen(this.el).catch(() => {}); }
  async pip() { try { if (document.pictureInPictureElement) await document.exitPictureInPicture(); else await this.video.requestPictureInPicture(); } catch { toast('Picture in picture is not available for this stream.'); } }

  tick() {
    const v = this.video, m = this.media;
    if (!m) return;
    if (m.kind !== 'live' && isFinite(v.duration) && v.duration > 0) {
      this.seek.value = Math.round((v.currentTime / v.duration) * 1000);
      this.time.textContent = `${dur(v.currentTime)} / ${dur(v.duration)}`;
      const now = Date.now();
      if (this.opts.onProgress && now - (this.lastProg || 0) > 10000) { this.lastProg = now; this.opts.onProgress(v.currentTime, v.duration); }
    }
  }

  applyAspect() { this.video.style.objectFit = { fit: 'contain', fill: 'cover', stretch: 'fill' }[prefs().aspect] || 'contain'; }
  cycleAspect() {
    const i = ASPECTS.findIndex((a) => a[0] === prefs().aspect);
    const n = ASPECTS[(i + 1) % ASPECTS.length];
    setPref('aspect', n[0]);
    players.forEach((p) => p.applyAspect());
    toast('Picture size: ' + n[1]);
  }

  // ------------------------------------------------------------ sharing with other people
  shareMenu() {
    const m = this.media;
    if (!m || m.kind !== 'live') { toast('Start a live channel first, then share it.'); return; }
    if (this.cast) { toast('Stop casting to the TV first.'); return; }
    if (this.share) { toast('This channel is already being shared. Use the buttons on the player.'); return; }
    shareDialog(m, (s) => this.shareStarted(s));
  }

  shareStarted(s) {
    this.teardown(); // the shared connection is the only one used; watch it back with "Watch here" if you like
    this.started = false;
    this.spin.hidden = true;
    this.msg.classList.remove('show');
    this.share = { ...s, watching: false };
    this.drawShare();
    clearInterval(this.shareTimer);
    this.shareTimer = setInterval(() => this.pollShare(), 4000);
  }

  async pollShare() {
    const sh = this.share;
    if (!sh) return clearInterval(this.shareTimer);
    try {
      const { sessions } = await api.get('/api/share');
      const now = sessions.find((x) => x.key === sh.key);
      if (!this.share || this.share.key !== sh.key) return;
      if (!now) { // stopped elsewhere or expired
        this.share = null; clearInterval(this.shareTimer); this.drawShare();
        toast('Sharing ended.');
        if (this.media) this.play(this.media);
        return;
      }
      Object.assign(this.share, now);
      this.drawShare();
    } catch { /* keep showing the last state */ }
  }

  drawShare() {
    const s = this.share;
    if (!s) { if (!this.cast) { this.castBanner.hidden = true; this.el.classList.remove('casting'); } this.castBanner.classList.remove('mini'); return; }
    this.castBanner.hidden = false;
    this.castBanner.classList.toggle('mini', s.watching);
    this.el.classList.toggle('casting', !s.watching);
    const count = h('div.p-cast-sub', `${s.viewers || 0} of ${s.max} watching${s.error ? ' · ' + s.error : ''}`);
    clear(this.castBanner).append(h('div.p-cast-box', icon('share', s.watching ? 18 : 30),
      h('div.p-cast-t', s.watching ? 'Sharing' : 'Sharing “' + (this.media && this.media.title || 'this channel') + '”'),
      count,
      h('div.p-msg-actions',
        h('button', { type: 'button', onclick: () => navigator.clipboard.writeText(s.link || s.localLink).then(() => toast('Link copied'), () => toast('Could not copy the link', 'error')) }, icon('copy', 15), h('span', 'Copy link')),
        s.watching ? null : h('button', { type: 'button', onclick: () => this.shareWatch() }, icon('play', 15), h('span', 'Watch here')),
        h('button.primary', { type: 'button', onclick: () => this.shareStop() }, 'Stop sharing'))));
  }

  async shareWatch() {
    const s = this.share;
    if (!s) return;
    s.watching = true;
    this.drawShare();
    this.spin.hidden = false;
    try { await this.attempt(s.mode === 'ts' ? 'ts' : 'hls', s.watchUrl, true); } catch (e) {
      this.teardown();
      if (this.share) { this.share.watching = false; this.drawShare(); }
      this.spin.hidden = true;
      toast('Could not play it here: ' + e.message + (/full/i.test(e.message) ? '' : ''), 'error');
    }
  }

  async shareStop() {
    const s = this.share;
    if (!s) return;
    try { await api.post('/api/share/stop', { key: s.key }); } catch (e) { toast(e.message, 'error'); return; }
    this.share = null;
    clearInterval(this.shareTimer);
    this.drawShare();
    this.teardown();
    toast('Stopped sharing');
    if (this.media) this.play(this.media);
  }

  // ------------------------------------------------------------ casting (DLNA)
  async castMenu(anchor) {
    const m = this.media;
    if (!m || m.kind === 'rec') { toast('Start a channel or movie first, then cast it.'); return; }
    if (this.share) { toast('Stop sharing first, then cast to the TV.'); return; }
    const list = h('div');
    const draw = (devs, note) => {
      clear(list).append(h('div.pm-head', 'Cast to TV'),
        ...devs.map((d) => this.item(d.name + (d.model ? ' · ' + d.model : ''), this.cast && this.cast.dev === d.id, () => this.startCast(d))),
        ...(note ? [h('div.pm-note', note)] : []),
        h('div.pm-sep'), h('button.pm-item', { type: 'button', onclick: () => search(true) }, h('span.pm-check', icon('refresh', 14)), 'Search again'),
        h('button.pm-item', { type: 'button', onclick: () => { this.closeMenu(); this.addTv(); } }, h('span.pm-check', icon('plus', 14)), 'Add a TV by address…'),
        h('button.pm-item', { type: 'button', onclick: () => { this.closeMenu(); remoteDialog(); } }, h('span.pm-check'), 'Use your phone as a remote…'));
    };
    const search = async (refresh) => {
      draw([], 'Searching your network…');
      try {
        const { devices } = await api.get('/api/cast/devices' + (refresh ? '?refresh=1' : ''));
        draw(devices, devices.length ? '' : 'No TVs found. Turn the TV on, make sure it is on the same Wi-Fi or network as this PC, and allow My TV through the Windows firewall if asked.');
      } catch (e) { draw([], 'Search failed: ' + e.message); }
    };
    this.openMenu(anchor, (menu) => { menu.classList.add('cast'); menu.append(list); });
    search(false);
  }

  addTv() {
    const input = h('input', { type: 'text', placeholder: 'TV IP address, for example 192.168.1.40', 'aria-label': 'TV address' });
    const err = h('div.form-error', { role: 'alert' });
    const go = async () => {
      err.textContent = '';
      try { await api.get('/api/cast/devices?manual=' + encodeURIComponent(input.value.trim())); mdl.close(); toast('TV added. Open the cast menu again.'); } catch (e) { err.textContent = e.message; }
    };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
    const mdl = modal({ title: 'Add a TV', body: h('div.form', h('p.muted', 'On a Samsung TV: Settings > Network > Network Status > IP Settings shows its address.'), input, err), actions: [h('button', { type: 'button', onclick: () => mdl.close() }, 'Cancel'), h('button.primary', { type: 'button', onclick: go }, 'Add')] });
  }

  async startCast(dev) {
    const m = this.media;
    const pos = m.kind === 'live' ? 0 : this.video.currentTime || 0;
    this.lastLocalPos = pos;
    this.teardown(); // free the provider connection: the TV will open its own
    this.cast = { dev: dev.id, name: dev.name, paused: false };
    this.drawCast();
    await this.castSend(m, pos);
  }

  async castSend(m, resume) {
    this.spin.hidden = true;
    // A new thing on the TV: answers still coming about the one before are dropped.
    clearTimeout(this.castTimer);
    const c = this.cast, seq = (c.seq || 0) + 1;
    Object.assign(c, { seq, sending: seq, yielded: '', ended: false, position: m.kind === 'live' ? 0 : resume, duration: 0 });
    this.lastLocalPos = c.position;
    this.drawCast('Sending to ' + c.name + '…');
    // While waiting, the TV may have been let go of (the phone took it) or sent something newer.
    const stale = () => this.cast !== c || c.seq !== seq;
    try {
      // The key tells this cast from whatever is on the TV later. A control pressed before it is here waits for it.
      c.answer = api.post('/api/cast/play', { device: c.dev, src: m.src, type: m.type || 'live', id: m.id, series: m.seriesId, ext: m.ext, title: m.title, resume }).then((a) => a.cast);
      const key = await c.answer;
      if (stale()) return;
      c.sending = 0;
      c.key = key;
      c.paused = false;
      this.drawCast();
      this.watchCast(c.yielded ? 0 : 5000); // the phone was seen meanwhile: ask at once whose cast the TV has
    } catch (e) {
      // The phone was seen on that TV while this was on its way: nothing is to start here, by Stop casting neither.
      // A newer send takes over `sending`: what is seen then is about that one, and this failure says nothing.
      const phones = this.cast === c && c.sending === seq && c.yielded;
      if (!phones && stale()) return;
      toast('Could not cast to ' + c.name + ': ' + e.message, 'error');
      if (phones) { this.releaseCast(); this.notice(phones); return; }
      this.cast = null;
      this.drawCast();
      this.play({ ...m, resume: this.lastLocalPos || m.resume || 0 });
    }
  }

  // `c` is the cast meant: the player may have dropped it, or sent something newer on it, by the time this goes out.
  async castControl(action, c = this.cast) {
    if (!c) return;
    const seq = c.seq;
    const key = await c.answer.catch(() => null);
    if (!key) return; // the cast was never made: nothing of ours to act on
    try {
      const { stale } = await api.post('/api/cast/control', { device: c.dev, action, cast: key });
      // Something newer is on the TV (the phone's): it was sent nothing, and it is not ours to control any more.
      // Unless the newer thing is this player's own: then there is nothing to let go of.
      if (stale && this.cast === c && c.seq === seq) {
        this.releaseCast();
        this.notice(c.name + ' is playing something else now.');
      }
    } catch (e) { if (action !== 'stop') toast(e.message, 'error'); }
  }

  // Asks every few seconds what the TV is doing, so that the buttons match it and your place in a film is kept.
  watchCast(first = 5000) {
    clearTimeout(this.castTimer);
    const c = this.cast, seq = c && c.seq;
    if (!c) return;
    const ask = async () => {
      let s = null;
      try { s = await api.get('/api/cast/status?device=' + c.dev); } catch { /* ask again */ }
      if (this.cast !== c || c.seq !== seq) return;
      if (s) this.castStatus(s);
      if (this.cast === c && !c.ended) this.castTimer = setTimeout(ask, 5000);
    };
    this.castTimer = setTimeout(ask, first);
  }

  // Leaves cast mode for a TV that is no longer ours: it is told nothing, and nothing starts here.
  releaseCast() {
    clearTimeout(this.castTimer);
    this.cast = null;
    this.drawCast();
    this.stop();
  }

  castStatus(s) {
    const c = this.cast, m = this.media;
    // Something else is on the TV now, or nothing: the place it reports is not of what was sent from here.
    if (s.state === 'none' || s.cast !== c.key) {
      this.releaseCast();
      this.notice(s.cast ? c.yielded || c.name + ' is playing something else now.' : 'Casting to ' + c.name + ' has stopped.');
      return;
    }
    c.yielded = ''; // the TV has what was sent from here
    if (m && m.kind !== 'live' && s.position > 0) {
      c.position = this.lastLocalPos = s.position;
      c.duration = s.duration;
      if (this.opts.onProgress && s.duration > 0) this.opts.onProgress(s.position, s.duration);
    }
    if (s.state === 'ended') { c.ended = true; this.drawCast(); return; }
    if ((s.state === 'playing' || s.state === 'paused') && c.paused !== (s.state === 'paused')) { // paused with the TV's remote
      c.paused = s.state === 'paused';
      this.drawCast();
    }
  }

  drawCast(status) {
    const c = this.cast;
    this.castBanner.hidden = !c;
    this.el.classList.toggle('casting', !!c);
    if (!c) return;
    // The panel covers the controls, and so the cast menu: the way to the phone remote is repeated here.
    const box = (title, sub, ...buttons) => clear(this.castBanner).append(h('div.p-cast-box', icon('cast', 30),
      h('div.p-cast-t', title), h('div.p-cast-sub', sub), h('div.p-msg-actions', ...buttons),
      h('button.link.p-cast-remote', { type: 'button', onclick: () => remoteDialog() }, 'Use your phone as a remote…')));
    if (c.ended) { // the TV stopped by itself
      const live = !this.media || this.media.kind === 'live';
      const finished = !live && c.duration > 0 && c.position >= c.duration - 30;
      const from = live || finished ? 0 : c.position;
      box(c.name + (finished ? ' finished playing' : ' stopped playing'),
        live ? 'Cast again to rejoin the channel.' : from ? `Cast again to carry on from ${dur(from)}.` : 'Cast again to start it from the beginning.',
        h('button.primary', { type: 'button', onclick: () => this.castSend(this.media, from) }, icon('cast', 16), h('span', 'Cast again')),
        h('button', { type: 'button', onclick: () => this.stopCast() }, icon('play', 16), h('span', 'Watch here')));
      return;
    }
    box(status || 'Casting to ' + c.name, 'Playing on the TV. This window is not playing video.',
      h('button', { type: 'button', onclick: async () => { c.paused = !c.paused; await this.castControl(c.paused ? 'pause' : 'resume'); this.drawCast(); } }, icon(c.paused ? 'play' : 'pause', 16), h('span', c.paused ? 'Resume' : 'Pause')),
      h('button.primary', { type: 'button', onclick: () => this.stopCast() }, 'Stop casting'));
  }

  async stopCast() {
    const c = this.cast;
    if (!c) return;
    clearTimeout(this.castTimer);
    const seq = ++c.seq; // an answer still on its way is about the cast being stopped
    const sent = this.castControl('stop');
    // A TV that has stopped may be off and slow to answer. That it is someone else's by now is said at once.
    await (c.ended ? Promise.race([sent, new Promise((r) => setTimeout(r, 1000))]) : sent);
    // Let go of while waiting, or something else was picked and sent meanwhile: nothing is to start here.
    if (this.cast !== c || c.seq !== seq) return;
    this.cast = null;
    this.drawCast();
    const m = this.media;
    if (m) this.play({ ...m, resume: m.kind === 'live' ? 0 : this.lastLocalPos || 0 });
  }

  // ------------------------------------------------------------ menus
  openMenu(anchor, build) {
    this.closeMenu();
    const menu = h('div.pmenu', { role: 'menu' });
    build(menu);
    this.el.append(menu);
    this.menu = menu;
    this.menuOpen = true;
    const r = anchor.getBoundingClientRect(), pr = this.el.getBoundingClientRect();
    menu.style.right = Math.max(8, pr.right - r.right - 4) + 'px';
    menu.style.bottom = pr.bottom - r.top + 6 + 'px';
    const off = (e) => { if (!menu.contains(e.target) && !anchor.contains(e.target)) this.closeMenu(); };
    setTimeout(() => document.addEventListener('mousedown', off), 0);
    this.offMenu = () => document.removeEventListener('mousedown', off);
    const f = menu.querySelector('button'); if (f) f.focus();
  }
  closeMenu() { if (this.menu) { this.menu.remove(); this.menu = null; } if (this.offMenu) this.offMenu(); this.menuOpen = false; }
  item(label, active, fn, close = true) {
    return h('button.pm-item', { type: 'button', role: 'menuitemradio', 'aria-checked': !!active, class: active ? 'on' : '', onclick: () => { fn(); if (close) this.closeMenu(); } }, h('span.pm-check', active ? icon('check', 14) : null), label);
  }

  speedMenu(a) {
    this.openMenu(a, (m) => {
      m.append(h('div.pm-head', 'Speed'), ...SPEEDS.map((s) => this.item(s === 1 ? 'Normal' : s + '×', this.video.playbackRate === s, () => { this.video.playbackRate = s; })));
    });
  }
  sleepMenu(a) {
    this.openMenu(a, (m) => {
      const left = sleep.at ? Math.ceil((sleep.at - Date.now()) / 60000) : 0;
      m.append(h('div.pm-head', left ? `Sleep timer (${left} min left)` : 'Sleep timer'),
        this.item('Off', !sleep.at, () => sleep.set(0)),
        ...[15, 30, 45, 60, 90].map((n) => this.item(n + ' minutes', false, () => sleep.set(n))));
    });
  }
  aspectLabel() { return (ASPECTS.find((a) => a[0] === prefs().aspect) || ASPECTS[0])[1]; }

  tracksMenu(a) {
    const v = this.video;
    this.openMenu(a, (m) => {
      // Audio
      let audio = [];
      if (this.hls && this.hls.audioTracks.length > 1) audio = this.hls.audioTracks.map((t, i) => ({ label: t.name || t.lang || 'Track ' + (i + 1), on: this.hls.audioTrack === i, set: () => { this.hls.audioTrack = i; } }));
      else if (v.audioTracks && v.audioTracks.length > 1) audio = [...v.audioTracks].map((t, i) => ({ label: t.label || t.language || 'Track ' + (i + 1), on: t.enabled, set: () => [...v.audioTracks].forEach((x, j) => { x.enabled = j === i; }) }));
      if (audio.length) m.append(h('div.pm-head', 'Audio'), ...audio.map((t) => this.item(t.label, t.on, t.set)));

      // Subtitles
      const subs = [];
      if (this.hls) this.hls.subtitleTracks.forEach((t, i) => subs.push({ label: t.name || t.lang || 'Subtitles ' + (i + 1), on: this.hls.subtitleTrack === i && this.hls.subtitleDisplay, set: () => { this.hls.subtitleTrack = i; this.hls.subtitleDisplay = true; } }));
      else [...v.textTracks].filter((t) => !this.ext.some((e) => e.el.track === t) && (t.kind === 'subtitles' || t.kind === 'captions')).forEach((t, i) => subs.push({ label: t.label || t.language || 'Subtitles ' + (i + 1), on: t.mode === 'showing', set: () => { this.subsOff(); t.mode = 'showing'; } }));
      this.ext.forEach((e) => subs.push({ label: e.label, on: e.el.track.mode === 'showing', set: () => { this.subsOff(); e.el.track.mode = 'showing'; } }));
      const anyOn = subs.some((s) => s.on);
      m.append(h('div.pm-head', 'Subtitles'), this.item('Off', !anyOn, () => this.subsOff()), ...subs.map((s) => this.item(s.label, s.on, s.set)));
      m.append(h('button.pm-item', { type: 'button', onclick: () => { this.closeMenu(); this.pickSubtitle(); } }, h('span.pm-check', icon('plus', 14)), 'Add subtitle file…'));
      m.append(h('div.pm-head', 'Subtitle size'), ...[[80, 'Small'], [100, 'Normal'], [130, 'Large'], [170, 'Huge']].map(([n, l]) => this.item(l, prefs().subSize === n, () => { setPref('subSize', n); applySubSize(); })));
    });
  }
  subsOff() {
    if (this.hls) this.hls.subtitleDisplay = false;
    [...this.video.textTracks].forEach((t) => { if (t.mode === 'showing') t.mode = 'disabled'; });
  }
  pickSubtitle() {
    const inp = h('input', { type: 'file', accept: '.srt,.vtt', onchange: async () => {
      const f = inp.files[0];
      if (!f) return;
      try {
        const text = srtToVtt(await readSubtitle(f));
        const url = URL.createObjectURL(new Blob([text], { type: 'text/vtt' }));
        const el = h('track', { kind: 'subtitles', label: f.name, src: url, default: true });
        this.video.append(el);
        this.subsOff();
        el.track.mode = 'showing';
        this.ext.push({ label: f.name, el });
        toast('Subtitles loaded: ' + f.name);
      } catch (e) { toast('Could not read that subtitle file', 'error'); }
    } });
    inp.click();
  }
}

export function applySubSize() { document.documentElement.style.setProperty('--cue-size', prefs().subSize + '%'); }
