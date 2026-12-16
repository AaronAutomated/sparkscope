// Shared helpers: formatting, clipboard, JSON highlighting, hex dumps, virtual list, splitters.

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

const p2 = (n) => String(n).padStart(2, '0');
const p3 = (n) => String(n).padStart(3, '0');
export function fmtTime(ts) {
  const d = new Date(ts);
  return `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}.${p3(d.getMilliseconds())}`;
}
export function fmtDateTime(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${fmtTime(ts)}`;
}
// Sparkplug timestamps are epoch milliseconds; anything outside a sane range is shown raw.
export function fmtEpoch(v) {
  const n = Number(v);
  if (v == null || !Number.isFinite(n)) return '';
  return n > 1e11 && n < 1e14 ? fmtDateTime(n) : String(v);
}
export function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}
export function fmtCount(n) {
  if (n < 10000) return String(n);
  if (n < 1e6) return `${(n / 1000).toFixed(n < 1e5 ? 1 : 0)}k`;
  return `${(n / 1e6).toFixed(1)}M`;
}
export function ago(ts, now = Date.now()) {
  const s = Math.max(0, (now - ts) / 1000);
  if (s < 1.5) return 'now';
  if (s < 60) return `${Math.round(s)}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s ago`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m ago`;
}

export function b64ToBytes(b64) {
  const bin = atob(b64 || '');
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
export function utf8Strict(bytes) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch (e) { return null; }
}

// navigator.clipboard only exists on https/localhost; fall back so copying works over plain http too.
export async function copyText(text, label = 'Copied') {
  let ok = false;
  try {
    if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); ok = true; }
  } catch (e) { /* fall through */ }
  if (!ok) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
  }
  toast(ok ? `${label} (${fmtBytes(new Blob([text]).size)})` : 'Copy failed — select the text and press Ctrl+C', ok ? 'info' : 'error');
  return ok;
}

export function download(name, data, type = 'application/octet-stream') {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export function toast(text, level = 'info') {
  const host = $('#toasts');
  const el = document.createElement('div');
  el.className = `toast ${level}`;
  el.textContent = text;
  host.appendChild(el);
  setTimeout(() => el.remove(), level === 'error' ? 6000 : 2500);
}

export function highlightJson(text) {
  if (text.length > 600000) return esc(text);
  return esc(text).replace(
    /(&quot;(?:\\.|[^\\&]|&(?!quot;))*?&quot;)(\s*:)?|\b(true|false)\b|\b(null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g,
    (m, str, colon, bool, nul, num) => {
      if (str) return colon ? `<span class="j-key">${str}</span>${colon}` : `<span class="j-str">${str}</span>`;
      if (bool) return `<span class="j-bool">${bool}</span>`;
      if (nul) return `<span class="j-null">${nul}</span>`;
      return `<span class="j-num">${num}</span>`;
    },
  );
}

export function hexDump(bytes, max = 262144) {
  const n = Math.min(bytes.length, max);
  const lines = [];
  for (let off = 0; off < n; off += 16) {
    let hex = '';
    let asc = '';
    for (let i = 0; i < 16; i++) {
      if (off + i < n) {
        const b = bytes[off + i];
        hex += b.toString(16).padStart(2, '0') + ' ';
        asc += b >= 32 && b < 127 ? String.fromCharCode(b) : '.';
      } else hex += '   ';
      if (i === 7) hex += ' ';
    }
    lines.push(`${off.toString(16).padStart(8, '0')}  ${hex} ${asc}`);
  }
  if (n < bytes.length) lines.push(`… ${bytes.length - n} more bytes not shown (use Download for the full payload)`);
  return lines.join('\n');
}

// Text for a Sparkplug metric value. Scalars print plainly; structures print as compact JSON.
export function valueText(v, type) {
  if (v === null || v === undefined) return 'null';
  if (type === 'DateTime' && (typeof v === 'number' || typeof v === 'string')) return `${fmtEpoch(v)}  (${v})`;
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}
export function valueClass(v) {
  if (v === null || v === undefined) return 'v-null';
  if (typeof v === 'boolean') return v ? 'v-true' : 'v-false';
  if (typeof v === 'number') return 'v-num';
  if (typeof v === 'object') return 'v-obj';
  return 'v-str';
}
export function propsText(props) {
  if (!props) return '';
  return Object.entries(props).map(([k, p]) => `${k}=${p && typeof p.value === 'object' && p.value !== null ? JSON.stringify(p.value) : p ? p.value : ''}`).join(', ');
}
export function tsv(rows) {
  return rows.map((r) => r.map((c) => String(c ?? '').replace(/[\t\r\n]+/g, ' ')).join('\t')).join('\n');
}

// Fixed-row-height virtual list. renderRow(i) returns the row's inner HTML and optional class.
export class VList {
  constructor(el, rowH, renderRow) {
    this.el = el; this.rowH = rowH; this.renderRow = renderRow; this.count = 0; this.queued = false;
    el.classList.add('vlist');
    el.innerHTML = '<div class="vl-space"><div class="vl-rows"></div></div>';
    this.space = el.firstChild;
    this.rows = this.space.firstChild;
    el.addEventListener('scroll', () => this.invalidate(), { passive: true });
    new ResizeObserver(() => this.invalidate()).observe(el);
  }
  setCount(n) { this.count = n; this.invalidate(); }
  invalidate() {
    if (this.queued) return;
    this.queued = true;
    requestAnimationFrame(() => { this.queued = false; this.render(); });
  }
  render() {
    const { el, rowH, count } = this;
    if (!el.offsetParent) return; // hidden tab
    if (this.stick) el.scrollTop = count * rowH;
    this.space.style.height = `${count * rowH}px`;
    const first = Math.max(0, Math.floor(el.scrollTop / rowH) - 4);
    const last = Math.min(count, Math.ceil((el.scrollTop + el.clientHeight) / rowH) + 4);
    // Reuse row elements so a click never lands on a node that was just replaced.
    const keep = new Map();
    for (const row of [...this.rows.children]) {
      const i = Number(row.dataset.i);
      if (i >= first && i < last) keep.set(i, row); else row.remove();
    }
    let prev = null;
    for (let i = first; i < last; i++) {
      const r = this.renderRow(i);
      let row = keep.get(i);
      if (!row) {
        row = document.createElement('div');
        row.dataset.i = i;
        row.style.height = `${rowH}px`;
      }
      const cls = `vl-row ${r.cls || ''}`;
      if (row.className !== cls) row.className = cls;
      if (row.rowHtml !== r.html) { row.innerHTML = r.html; row.rowHtml = r.html; }
      const want = prev ? prev.nextSibling : this.rows.firstChild;
      if (row !== want) this.rows.insertBefore(row, want);
      prev = row;
    }
    this.rows.style.transform = `translateY(${first * rowH}px)`;
    if (this.stick) el.scrollTop = count * rowH;
  }
  scrollTo(i) {
    const top = i * this.rowH;
    if (top < this.el.scrollTop) this.el.scrollTop = top;
    else if (top + this.rowH > this.el.scrollTop + this.el.clientHeight) this.el.scrollTop = top + this.rowH - this.el.clientHeight;
  }
  indexAt(target) {
    const row = target.closest('.vl-row');
    return row && this.rows.contains(row) ? Number(row.dataset.i) : -1;
  }
}

// Draggable divider. Resizes `target` (the pane before the handle) and remembers the size.
export function splitter(handle, target, { key, axis = 'x', min = 160, max = 0.8 }) {
  const prop = axis === 'x' ? 'width' : 'height';
  const saved = Number(localStorage.getItem(`split.${key}`));
  if (saved) target.style[prop] = `${saved}px`;
  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    const start = axis === 'x' ? e.clientX : e.clientY;
    const size = target.getBoundingClientRect()[prop];
    const limit = target.parentElement.getBoundingClientRect()[prop] * max;
    const move = (ev) => {
      const next = Math.max(min, Math.min(limit, size + (axis === 'x' ? ev.clientX : ev.clientY) - start));
      target.style[prop] = `${next}px`;
    };
    const up = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      localStorage.setItem(`split.${key}`, Math.round(target.getBoundingClientRect()[prop]));
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
  });
}

export const KIND = { TEXT: 0, JSON: 1, BINARY: 2, SPARKPLUG: 3, EMPTY: 4 };
