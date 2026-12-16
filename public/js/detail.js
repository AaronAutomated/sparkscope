// The message viewer: a large, selectable, copyable view of one message with a
// Sparkplug metric table, pretty JSON, plain text, hex and base64 decoders.

import { esc, fmtDateTime, fmtTime, fmtEpoch, fmtBytes, b64ToBytes, utf8Strict, copyText, download, highlightJson, hexDump, valueText, valueClass, propsText, tsv, toast } from './util.js';

const DECODERS = [['auto', 'Auto detect'], ['sparkplug', 'Sparkplug B'], ['json', 'JSON (pretty)'], ['text', 'Plain text'], ['hex', 'Hex dump'], ['base64', 'Base64']];
const MAX_ROWS = 3000;

export function metricRowsTsv(metrics) {
  return tsv([['Name', 'Alias', 'Type', 'Value', 'Timestamp', 'Properties'],
    ...metrics.map((m) => [m.name ?? '', m.alias ?? '', m.datatype ?? m.type ?? '', valueText(m.value), m.timestamp ?? m.ts ?? '', propsText(m.properties ?? m.props)])]);
}

// Detail block for one metric: full JSON, plus a real table when the value is a DataSet.
export function metricDetailHtml(m) {
  let html = '';
  const v = m.value;
  if (v && typeof v === 'object' && Array.isArray(v.columns) && Array.isArray(v.rows)) {
    html += `<table class="ds"><thead><tr>${v.columns.map((c, i) => `<th>${esc(c)}<small>${esc(v.types[i] || '')}</small></th>`).join('')}</tr></thead><tbody>${
      v.rows.map((r) => `<tr>${r.map((c) => `<td class="${valueClass(c)}">${esc(valueText(c))}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
  }
  html += `<pre class="code">${highlightJson(JSON.stringify(m, null, 2))}</pre>`;
  return html;
}

export class Detail {
  constructor(host, opts = {}) {
    this.host = host;
    this.opts = opts;
    this.msg = null;
    this.history = [];
    this.count = 0;
    this.decoder = 'auto';
    this.spView = 'metrics';
    this.wrap = localStorage.getItem('detail.wrap') !== '0';
    this.live = true;
    this.filter = '';
    this.sort = { col: null, dir: 1 };
    this.expanded = new Set();
    this.pending = null;
    this.unseen = 0;

    host.classList.add('detail');
    host.innerHTML = `
      <div class="d-empty">${esc(opts.emptyText || 'Select a message')}</div>
      <div class="d-main" hidden>
        <div class="d-head">
          <div class="d-topic"><span class="d-topic-text"></span><button class="icon" data-act="copyTopic" title="Copy topic">⧉</button></div>
          <div class="d-badges"></div>
        </div>
        <div class="d-bar">
          <label class="lbl">Decoder</label>
          <select class="d-decoder">${DECODERS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select>
          <span class="seg d-spviews" hidden><button data-spview="metrics">Metrics</button><button data-spview="json">JSON</button></span>
          <input class="d-filter" type="search" placeholder="Filter metrics…" hidden>
          <span class="grow"></span>
          ${opts.history ? `<button class="toggle d-live" data-act="live" title="Follow the newest message on this topic">● Live</button>
          <button class="icon" data-act="prev" title="Older message">◀</button><span class="d-pos"></span><button class="icon" data-act="next" title="Newer message">▶</button>` : ''}
          <button class="toggle d-wrap" data-act="wrap" title="Wrap long lines">Wrap</button>
          <button data-act="copy" title="Copy what is shown">Copy</button>
          <button data-act="copyRaw" title="Copy the raw payload as text (or base64 when binary)">Copy raw</button>
          <button data-act="download" title="Download the raw payload">Download</button>
          ${opts.onPublish ? '<button data-act="publish" title="Open this topic and payload in the Publish tab">To Publish</button>' : ''}
          <button class="icon" data-act="max" title="Maximize / restore this viewer">⤢</button>
        </div>
        <div class="d-body">
          ${opts.history ? '<div class="d-history"><div class="d-history-head">History</div><div class="d-history-list"></div></div><div class="split-x d-hsplit"></div>' : ''}
          <div class="d-view" tabindex="0"></div>
        </div>
      </div>`;
    const q = (s) => host.querySelector(s);
    this.el = {
      empty: q('.d-empty'), main: q('.d-main'), topic: q('.d-topic-text'), badges: q('.d-badges'), decoder: q('.d-decoder'),
      spviews: q('.d-spviews'), filter: q('.d-filter'), live: q('.d-live'), pos: q('.d-pos'), wrap: q('.d-wrap'),
      view: q('.d-view'), hist: q('.d-history-list'),
    };

    this.el.decoder.addEventListener('change', () => {
      this.decoder = this.el.decoder.value;
      if (this.opts.onDecoder) this.opts.onDecoder(this.decoder);
      if (this.decoder === 'sparkplug' && this.msg && !this.msg.sparkplug && !this.msg.spError && this.opts.select) this.opts.select(this.msg.id, true);
      else this.renderView(true);
    });
    this.el.filter.addEventListener('input', () => { this.filter = this.el.filter.value.trim().toLowerCase(); this.renderView(true); });
    host.addEventListener('click', (e) => this.onClick(e));
    document.addEventListener('selectionchange', () => {
      if (this.pending && !this.selecting()) { const m = this.pending; this.pending = null; this.show(m); }
    });
  }

  selecting() {
    const s = document.getSelection();
    return !!s && !s.isCollapsed && this.el.view.contains(s.anchorNode);
  }

  clear(text) {
    this.msg = null; this.history = []; this.pending = null; this.unseen = 0;
    this.el.main.hidden = true;
    this.el.empty.hidden = false;
    if (text) this.el.empty.textContent = text;
  }

  // A topic was selected: its history plus the latest message.
  setTopic(topic, count, history, msg) {
    this.history = history || [];
    this.count = count;
    this.expanded.clear();
    this.pending = null;
    this.unseen = 0;
    this.live = true;
    this.show(msg, true);
  }

  // New messages arrived on the watched topic.
  addHistory(count, metas, msg) {
    this.count = count;
    this.history.push(...metas);
    if (this.history.length > 100) this.history.splice(0, this.history.length - 100);
    if (this.live && msg) {
      if (this.selecting()) { this.pending = msg; this.renderHistory(); this.renderBar(); } else this.show(msg);
    } else {
      this.unseen += metas.length;
      this.renderHistory();
      this.renderBar();
    }
  }

  show(msg, resetScroll) {
    if (!msg) return this.clear('That message is no longer in the history buffer');
    const sameTopic = this.msg && this.msg.topic === msg.topic;
    this.msg = msg;
    if (this.live) this.unseen = 0;
    this.el.empty.hidden = true;
    this.el.main.hidden = false;
    this.el.topic.textContent = msg.topic;
    const b = [`<span class="badge">QoS ${msg.qos}</span>`];
    if (msg.retain) b.push('<span class="badge warn">Retained</span>');
    if (msg.dup) b.push('<span class="badge">DUP</span>');
    b.push(`<span class="badge">${fmtBytes(msg.size)}${msg.size >= 1024 ? ` (${msg.size} bytes)` : ''}</span>`);
    b.push(`<span class="badge" title="Received">${fmtDateTime(msg.ts)}</span>`);
    b.push(`<span class="badge dim">#${msg.id}</span>`);
    if (msg.spTopic) b.push(`<span class="badge sp">Sparkplug B · ${esc(msg.spTopic.type)}</span>`);
    if (msg.truncated) b.push('<span class="badge warn">Truncated for display</span>');
    if (this.opts.history) b.push(`<span class="badge dim">${this.count} received on this topic</span>`);
    this.el.badges.innerHTML = b.join('');
    this.renderHistory();
    this.renderView(resetScroll || !sameTopic);
  }

  mode() {
    const m = this.msg;
    if (!m._bytes) { m._bytes = b64ToBytes(m.b64); m._text = utf8Strict(m._bytes); }
    if (this.decoder !== 'auto') return this.decoder;
    if (m.sparkplug) return 'sparkplug';
    if (m._text != null) {
      const t = m._text.trim();
      if (t.startsWith('{') || t.startsWith('[')) { try { m._json = JSON.parse(t); return 'json'; } catch (e) { /* plain text */ } }
      return /[\x00-\x08\x0e-\x1f]/.test(m._text.slice(0, 2000)) ? 'hex' : 'text';
    }
    return 'hex';
  }

  filteredMetrics() {
    const sp = this.msg.sparkplug;
    let rows = sp.metrics.map((m, i) => ({ m, i }));
    if (this.filter) {
      const f = this.filter;
      rows = rows.filter(({ m }) => `${m.name ?? ''}\n${m.alias ?? ''}\n${m.datatype}\n${valueText(m.value)}\n${propsText(m.properties)}`.toLowerCase().includes(f));
    }
    const { col, dir } = this.sort;
    if (col) {
      const key = { name: (m) => m.name ?? '', alias: (m) => Number(m.alias ?? -1), type: (m) => m.datatype, value: (m) => (typeof m.value === 'number' ? m.value : valueText(m.value)), ts: (m) => Number(m.timestamp ?? 0) }[col];
      rows.sort((a, b) => { const x = key(a.m); const y = key(b.m); return (x < y ? -1 : x > y ? 1 : a.i - b.i) * dir; });
    }
    return rows;
  }

  renderBar() {
    const mode = this.msg ? this.mode() : 'text';
    this.el.decoder.value = this.decoder;
    const spOk = mode === 'sparkplug' && this.msg.sparkplug;
    this.el.spviews.hidden = !spOk;
    this.el.filter.hidden = !(spOk && this.spView === 'metrics');
    for (const btn of this.el.spviews.children) btn.classList.toggle('on', btn.dataset.spview === this.spView);
    this.el.wrap.classList.toggle('on', this.wrap);
    if (this.opts.history) {
      this.el.live.classList.toggle('on', this.live);
      this.el.live.textContent = this.live ? (this.pending ? '● Live (held while selecting)' : '● Live') : `❚❚ Paused${this.unseen ? ` · ${this.unseen} new` : ''}`;
      const idx = this.history.findIndex((h) => h[0] === this.msg.id);
      this.el.pos.textContent = idx >= 0 ? `${idx + 1} / ${this.history.length}` : `– / ${this.history.length}`;
    }
  }

  renderHistory() {
    if (!this.opts.history || !this.msg) return;
    const cur = this.msg.id;
    let html = '';
    for (let i = this.history.length - 1; i >= 0; i--) {
      const [id, ts, size, , retain, preview] = this.history[i];
      html += `<div class="h-row${id === cur ? ' sel' : ''}" data-id="${id}" title="${esc(preview)}"><span class="h-time">${fmtTime(ts)}</span><span class="h-size">${fmtBytes(size)}${retain ? ' · R' : ''}</span></div>`;
    }
    this.el.hist.innerHTML = html;
  }

  renderView(resetScroll) {
    if (!this.msg) return;
    const v = this.el.view;
    const top = resetScroll ? 0 : v.scrollTop;
    const left = resetScroll ? 0 : v.scrollLeft;
    const m = this.msg;
    const mode = this.mode();
    this.renderBar();
    v.classList.toggle('nowrap', !this.wrap);
    let html;
    if (mode === 'sparkplug') {
      if (!m.sparkplug) html = `<div class="note error">This payload does not decode as Sparkplug B${m.spError ? `: ${esc(m.spError)}` : ''}.</div><pre class="code">${esc(hexDump(m._bytes, 4096))}</pre>`;
      else if (this.spView === 'json') html = `<pre class="code">${highlightJson(JSON.stringify(m.sparkplug, null, 2))}</pre>`;
      else html = this.metricsHtml();
    } else if (mode === 'json') {
      let obj = m._json;
      let err = null;
      if (obj === undefined) { try { obj = JSON.parse(m._text ?? ''); } catch (e) { err = e.message; } }
      html = err ? `<div class="note error">Not valid JSON: ${esc(err)}</div><pre class="code">${esc(m._text ?? hexDump(m._bytes))}</pre>` : `<pre class="code">${highlightJson(JSON.stringify(obj, null, 2))}</pre>`;
    } else if (mode === 'text') {
      html = `<pre class="code">${esc(m._text ?? new TextDecoder().decode(m._bytes))}</pre>`;
      if (m.size === 0) html = '<div class="note">Empty payload (zero bytes). On a retained topic this clears the retained message.</div>';
    } else if (mode === 'base64') html = `<pre class="code wrap-any">${esc(m.b64)}</pre>`;
    else html = `<pre class="code">${esc(hexDump(m._bytes))}</pre>`;

    if (m.props && Object.keys(m.props).length) {
      html += `<div class="note"><b>MQTT 5 properties</b><pre class="code">${highlightJson(JSON.stringify(m.props, null, 2))}</pre></div>`;
    }
    v.innerHTML = html;
    v.scrollTop = top;
    v.scrollLeft = left;
  }

  metricsHtml() {
    const sp = this.msg.sparkplug;
    const rows = this.filteredMetrics();
    const info = [];
    if (sp.timestamp != null) info.push(`<span><b>Payload time</b> ${esc(fmtEpoch(sp.timestamp))} <i>(${esc(sp.timestamp)})</i></span>`);
    if (sp.seq != null) info.push(`<span><b>seq</b> ${esc(sp.seq)}</span>`);
    if (sp.uuid) info.push(`<span><b>uuid</b> ${esc(sp.uuid)}</span>`);
    if (sp.compressed) info.push(`<span><b>Compressed</b> ${esc(sp.compressed.algorithm)} ${sp.compressed.compressedSize} → ${sp.compressed.size} bytes</span>`);
    info.push(`<span><b>Metrics</b> ${rows.length === sp.metrics.length ? sp.metrics.length : `${rows.length} of ${sp.metrics.length}`}</span>`);
    const unresolved = sp.metrics.filter((m) => m.name == null).length;
    let html = `<div class="sp-info">${info.join('')}</div>`;
    if (unresolved) html += `<div class="note warn">${unresolved} metric${unresolved === 1 ? ' has' : 's have'} an alias but no name: the BIRTH that defines the alias has not been seen on this connection. Request a rebirth from the Sparkplug tab to resolve names.</div>`;
    const arrow = (c) => (this.sort.col === c ? (this.sort.dir > 0 ? ' ▲' : ' ▼') : '');
    html += `<table class="metrics"><thead><tr><th class="c-n">#</th><th data-sort="name">Name${arrow('name')}</th><th data-sort="alias">Alias${arrow('alias')}</th><th data-sort="type">Type${arrow('type')}</th><th data-sort="value">Value${arrow('value')}</th><th data-sort="ts">Timestamp${arrow('ts')}</th><th>Properties</th></tr></thead><tbody>`;
    for (const { m, i } of rows.slice(0, MAX_ROWS)) {
      const key = m.name ?? `alias:${m.alias}`;
      const open = this.expanded.has(key);
      const flags = (m.nameFromAlias ? '<span class="flag" title="Name resolved from the BIRTH alias table">alias→name</span>' : '')
        + (m.isHistorical ? '<span class="flag">historical</span>' : '') + (m.isTransient ? '<span class="flag">transient</span>' : '') + (m.isNull ? '<span class="flag">null</span>' : '');
      const text = valueText(m.value, m.datatype);
      html += `<tr class="m-row${open ? ' open' : ''}" data-i="${i}"><td class="c-n">${i}</td>`
        + `<td class="c-name">${m.name != null ? esc(m.name) : `<i class="dim">alias ${esc(m.alias)} (unresolved)</i>`}${flags}</td>`
        + `<td class="c-alias">${esc(m.alias ?? '')}</td><td class="c-type">${esc(m.datatype)}</td>`
        + `<td class="c-val ${valueClass(m.value)}"><span class="val">${esc(text.length > 400 && !open ? text.slice(0, 400) + ' …' : text)}</span><button class="icon rowcopy" data-copyval="${i}" title="Copy value">⧉</button></td>`
        + `<td class="c-ts" title="${esc(m.timestamp ?? '')}">${esc(fmtEpoch(m.timestamp))}</td><td class="c-props">${esc(propsText(m.properties))}</td></tr>`;
      if (open) html += `<tr class="m-exp"><td></td><td colspan="6">${metricDetailHtml(m)}</td></tr>`;
    }
    html += '</tbody></table>';
    if (rows.length > MAX_ROWS) html += `<div class="note">Showing the first ${MAX_ROWS} of ${rows.length} rows — narrow with the filter. Copy and the JSON view always include everything.</div>`;
    if (!sp.metrics.length) html += '<div class="note">This payload carries no metrics.</div>';
    return html;
  }

  shownText() {
    const m = this.msg;
    const mode = this.mode();
    if (mode === 'sparkplug' && m.sparkplug) return this.spView === 'json' ? JSON.stringify(m.sparkplug, null, 2) : metricRowsTsv(this.filteredMetrics().map((r) => r.m));
    if (mode === 'json') { try { return JSON.stringify(m._json ?? JSON.parse(m._text), null, 2); } catch (e) { return m._text ?? ''; } }
    if (mode === 'text') return m._text ?? new TextDecoder().decode(m._bytes);
    if (mode === 'base64') return m.b64;
    return hexDump(m._bytes, Infinity);
  }

  step(delta) {
    const idx = this.history.findIndex((h) => h[0] === this.msg.id);
    const next = this.history[(idx < 0 ? this.history.length - 1 : idx) + delta];
    if (next) this.pick(next[0]);
  }

  pick(id) {
    this.setLive(false);
    this.opts.select(id, this.decoder === 'sparkplug');
  }

  setLive(on) {
    if (this.live === on) return;
    this.live = on;
    this.pending = null;
    if (this.opts.onLive) this.opts.onLive(on);
    if (on && this.history.length) { this.unseen = 0; this.opts.select(this.history[this.history.length - 1][0], this.decoder === 'sparkplug'); }
    this.renderBar();
  }

  onClick(e) {
    const t = e.target;
    const m = this.msg;
    if (!m) return;
    const act = t.closest('[data-act]')?.dataset.act;
    if (act === 'copyTopic') return copyText(m.topic, 'Topic copied');
    if (act === 'copy') return copyText(this.shownText(), 'Copied');
    if (act === 'copyRaw') { this.mode(); return copyText(m._text ?? m.b64, m._text != null ? 'Raw payload copied' : 'Binary payload copied as base64'); }
    if (act === 'download') { this.mode(); return download(`${m.topic.replace(/[^\w.-]+/g, '_')}-${m.id}.${m._text != null ? (m._json !== undefined ? 'json' : 'txt') : 'bin'}`, m._bytes); }
    if (act === 'wrap') { this.wrap = !this.wrap; localStorage.setItem('detail.wrap', this.wrap ? '1' : '0'); return this.renderView(); }
    if (act === 'max') { this.host.classList.toggle('maximized'); return; }
    if (act === 'live') return this.setLive(!this.live);
    if (act === 'prev') return this.step(-1);
    if (act === 'next') return this.step(1);
    if (act === 'publish') { this.mode(); return this.opts.onPublish(m); }
    const spv = t.closest('[data-spview]');
    if (spv) { this.spView = spv.dataset.spview; return this.renderView(true); }
    const h = t.closest('.h-row');
    if (h) return this.pick(Number(h.dataset.id));
    const sortTh = t.closest('th[data-sort]');
    if (sortTh && this.el.view.contains(sortTh)) {
      const c = sortTh.dataset.sort;
      this.sort = this.sort.col === c ? (this.sort.dir > 0 ? { col: c, dir: -1 } : { col: null, dir: 1 }) : { col: c, dir: 1 };
      return this.renderView();
    }
    const cv = t.closest('[data-copyval]');
    if (cv) { const mm = m.sparkplug.metrics[Number(cv.dataset.copyval)]; return copyText(valueText(mm.value), 'Value copied'); }
    const row = t.closest('tr.m-row');
    if (row && !this.selecting()) {
      const mm = m.sparkplug.metrics[Number(row.dataset.i)];
      const key = mm.name ?? `alias:${mm.alias}`;
      if (this.expanded.has(key)) this.expanded.delete(key); else this.expanded.add(key);
      this.renderView();
    }
    return undefined;
  }
}

export { toast };
