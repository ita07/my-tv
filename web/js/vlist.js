// Windowed list: renders only the rows that are on screen, so 50,000 channels stay fast.
import { h } from './ui.js';

export class VList {
  constructor({ rowH, render, onRange, overscan = 6, label = 'List' }) {
    this.rowH = rowH;
    this.render = render;
    this.onRange = onRange;
    this.overscan = overscan;
    this.items = [];
    this.rows = new Map();
    this.cursor = -1;
    this.inner = h('div.vl-inner');
    this.el = h('div.vlist', { tabindex: 0, role: 'listbox', 'aria-label': label }, this.inner);
    let raf = 0;
    this.el.addEventListener('scroll', () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => this.update()); }, { passive: true });
    this.ro = new ResizeObserver(() => this.update(true));
    this.ro.observe(this.el);
  }

  setItems(items, keepScroll = false) {
    this.items = items;
    this.inner.style.height = items.length * this.rowH + 'px';
    if (!keepScroll) this.el.scrollTop = 0;
    this.cursor = Math.min(this.cursor, items.length - 1);
    this.update(true);
  }

  range() {
    const top = this.el.scrollTop, hgt = this.el.clientHeight || 600;
    return [Math.max(0, Math.floor(top / this.rowH) - this.overscan), Math.min(this.items.length, Math.ceil((top + hgt) / this.rowH) + this.overscan)];
  }

  update(force = false) {
    const [a, b] = this.range();
    if (!force && this.a === a && this.b === b) return;
    this.a = a; this.b = b;
    for (const [i, node] of this.rows) if (i < a || i >= b || force) { node.remove(); this.rows.delete(i); }
    for (let i = a; i < b; i++) {
      if (this.rows.has(i)) continue;
      const node = this.render(this.items[i], i, i === this.cursor);
      node.style.position = 'absolute';
      node.style.top = i * this.rowH + 'px';
      node.style.height = this.rowH + 'px';
      node.style.left = '0';
      node.style.right = '0';
      node.dataset.index = i;
      this.inner.append(node);
      this.rows.set(i, node);
    }
    if (this.onRange) this.onRange(this.items.slice(a, b), a, b);
  }

  refresh() { this.update(true); }
  refreshRow(i) {
    const old = this.rows.get(i);
    if (!old) return;
    const node = this.render(this.items[i], i, i === this.cursor);
    node.style.cssText = old.style.cssText;
    node.dataset.index = i;
    old.replaceWith(node);
    this.rows.set(i, node);
  }

  scrollTo(i, center = false) {
    const y = i * this.rowH, top = this.el.scrollTop, hgt = this.el.clientHeight;
    if (center) this.el.scrollTop = Math.max(0, y - hgt / 2 + this.rowH / 2);
    else if (y < top) this.el.scrollTop = y;
    else if (y + this.rowH > top + hgt) this.el.scrollTop = y + this.rowH - hgt;
    this.update();
  }

  setCursor(i) {
    const prev = this.cursor;
    this.cursor = Math.max(0, Math.min(this.items.length - 1, i));
    this.scrollTo(this.cursor);
    if (prev !== this.cursor) { this.refreshRow(prev); this.refreshRow(this.cursor); }
  }

  destroy() { this.ro.disconnect(); }
}
