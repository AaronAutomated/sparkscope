// Sparkplug tab: groups, edge nodes and devices with their live, merged metric values
// (BIRTH + every DATA since), lifecycle state, sequence tracking and spec health checks.
import { $, esc, fmtDateTime, fmtEpoch, ago, copyText, valueText, valueClass, propsText, toast } from './util.js';
import { metricDetailHtml, metricRowsTsv } from './detail.js';

const MAX_ROWS = 3000;
const WRITABLE = new Set(['Int8', 'Int16', 'Int32', 'Int64', 'UInt8', 'UInt16', 'UInt32', 'UInt64', 'Float', 'Double', 'Boolean', 'String', 'DateTime', 'Text', 'UUID']);
const TYPES = ['NBIRTH', 'NDATA', 'NDEATH', 'NCMD', 'DBIRTH', 'DDATA', 'DDEATH', 'DCMD'];

export function initSparkplug(app) {
  let tree = { groups: [], hosts: [] };
  let selKey = null;
  let info = null;
  let metrics = new Map();
  let filter = '';
  let sort = { col: 'name', dir: 1 };
  const expanded = new Set();
  let headHtml = '';

  const main = $('#spMain');
  main.innerHTML = `<div class="d-empty">No Sparkplug B traffic seen yet.\nSubscribe to spBv1.0/# (or #) and edge nodes appear here with their live metric values.</div>
    <div class="col fill" id="spBody" hidden>
      <div class="sp-head" id="spHead"></div>
      <div class="pane-bar">
        <input id="spFilter" type="search" placeholder="Filter metrics by name, value, type…">
        <span id="spCount" class="dim"></span>
        <span class="grow"></span>
        <button id="spCompose" title="Open the payload editor with a command addressed to this node or device">Compose command…</button>
        <button id="spRebirth" title="Publish an NCMD with Node Control/Rebirth = true to this edge node">Request rebirth</button>
        <button id="spCopyTsv" title="Copy the metric table (tab separated, pastes into Excel)">Copy table</button>
        <button id="spCopyJson">Copy JSON</button>
      </div>
      <div class="d-view" id="spView" tabindex="0"></div>
    </div>`;
  const view = $('#spView');

  // Diagnostic report: built by the server, copied here. If the browser refuses the clipboard
  // (plain http, no recent click), show the text so it can be copied by hand.
  let diagReq = 0;
  $('#spDiag').onclick = () => { diagReq = Date.now(); app.send({ t: 'report', req: diagReq, metrics: $('#spDiagValues').checked }); };
  app.on('report', async (m) => {
    if (m.req !== diagReq) return;
    if (await copyText(m.text, 'Diagnostic report copied')) return;
    const dlg = document.createElement('dialog');
    dlg.innerHTML = '<div style="padding:12px;display:flex;flex-direction:column;gap:8px"><b>Diagnostic report</b><textarea readonly style="width:min(80vw,900px);height:60vh"></textarea><div style="text-align:right"><button class="primary">Close</button></div></div>';
    dlg.querySelector('textarea').value = m.text;
    dlg.querySelector('button').onclick = () => dlg.close();
    dlg.addEventListener('close', () => dlg.remove());
    document.body.appendChild(dlg);
    dlg.showModal();
    dlg.querySelector('textarea').select();
  });

  const find = (key) => {
    for (const g of tree.groups) for (const n of g.nodes) {
      if (n.key === key) return { ent: n, node: n };
      for (const d of n.devices) if (d.key === key) return { ent: d, node: n };
    }
    return null;
  };
  const dot = (e) => `<span class="dot ${e.online === true ? 'on' : e.online === false ? 'off' : ''}" title="${e.online === true ? 'Online' : e.online === false ? 'Offline (DEATH received)' : 'Unknown'}"></span>`;

  function renderTree() {
    let html = '';
    for (const g of tree.groups) {
      html += `<div class="sp-row group">${esc(g.group)}</div>`;
      for (const n of g.nodes) {
        const bad = (n.issues || []).filter((i) => i.level !== 'info').length;
        html += `<div class="sp-row node${n.key === selKey ? ' sel' : ''}" data-key="${esc(n.key)}">${dot(n)}<span>${esc(n.node)}</span>${bad ? `<span class="sp-warn" title="${bad} health check finding${bad === 1 ? '' : 's'}">⚠ ${bad}</span>` : ''}<span class="meta">${n.metricCount} metrics</span></div>`;
        for (const d of n.devices) html += `<div class="sp-row device${d.key === selKey ? ' sel' : ''}" data-key="${esc(d.key)}">${dot(d)}<span>${esc(d.device)}</span><span class="meta">${d.metricCount} metrics</span></div>`;
      }
    }
    if (tree.hosts.length) {
      html += '<div class="sp-row group">Host applications (STATE)</div>';
      for (const h of tree.hosts) html += `<div class="sp-row" style="cursor:default;padding-left:18px">${dot(h)}<span>${esc(h.host)}</span><span class="meta">${h.online === true ? 'ONLINE' : h.online === false ? 'OFFLINE' : '?'}</span></div>`;
    }
    $('#spTree').innerHTML = html || '<div class="dim" style="padding:10px">Nothing under spBv1.0/ yet.</div>';
    main.querySelector('.d-empty').hidden = !!selKey;
    if (!selKey && tree.groups.length) main.querySelector('.d-empty').textContent = 'Pick an edge node or device on the left.';
  }

  function renderHead() {
    const f = selKey && find(selKey);
    if (!f) return;
    const { ent, node } = f;
    const status = ent.online === true ? 'ONLINE' : ent.online === false ? 'OFFLINE' : 'UNKNOWN';
    const base = `spBv1.0/${ent.group}`;
    const chips = TYPES.filter((t) => ent.counts[t]).map((t) => `<button class="link" data-topic="${esc(`${base}/${t}/${ent.node}${ent.device != null ? `/${ent.device}` : ''}`)}" title="Open this topic in the Topics tab">${t} × ${ent.counts[t]}</button>`).join(' · ');
    const cell = (label, v) => `<div><b>${label}</b><span>${v}</span></div>`;
    let html = `<div class="sp-title">${dot(ent)}<span>${esc(ent.group)} / ${esc(ent.node)}${ent.device != null ? ` / ${esc(ent.device)}` : ''}</span><span class="badge ${ent.online === false ? 'warn' : ''}">${status}</span><span class="badge dim">${ent.kind === 'node' ? 'Edge node' : 'Device'}</span></div><div class="sp-grid">`;
    html += cell('Group ID', esc(ent.group)) + cell('Edge node ID', esc(ent.node)) + (ent.device != null ? cell('Device ID', esc(ent.device)) : '');
    html += cell('bdSeq (from NBIRTH)', esc(node.bdSeq ?? '—')) + cell('Last seq', esc(node.lastSeq ?? '—')) + cell('Sequence gaps', node.seqGaps);
    html += cell('Birth received', ent.birthAt ? fmtDateTime(ent.birthAt) : 'not seen on this connection') + (ent.deathAt ? cell('Death received', fmtDateTime(ent.deathAt)) : '');
    html += cell('Last message', ent.lastAt ? `${esc(ent.lastType)} at ${fmtDateTime(ent.lastAt)}` : '—') + cell('Messages', chips || '—');
    html += '</div>';
    const issues = node.issues || [];
    if (issues.length) {
      html += `<ul class="sp-issues">${issues.map((i) => `<li class="${i.level}">${esc(i.text)}<small>${i.count > 1 ? `× ${i.count} · ` : ''}last ${fmtDateTime(i.at)}</small></li>`).join('')}</ul>`;
    }
    if (html === headHtml) return;
    const s = document.getSelection();
    if (s && !s.isCollapsed && $('#spHead').contains(s.anchorNode)) return;
    headHtml = html;
    $('#spHead').innerHTML = html;
  }

  const shape = (r) => { // metric record -> the same shape the message viewer uses
    const m = { name: r.name, alias: r.alias, datatype: r.type, value: r.value, timestamp: r.ts };
    if (r.isNull) m.isNull = true; if (r.isHistorical) m.isHistorical = true; if (r.isTransient) m.isTransient = true;
    if (r.props) m.properties = r.props;
    return m;
  };
  const passes = (r) => !filter || `${r.name ?? ''}\n${r.alias ?? ''}\n${r.type}\n${valueText(r.value)}\n${propsText(r.props)}`.toLowerCase().includes(filter);
  function sorted() {
    const rows = [...metrics.values()].filter(passes);
    const key = { name: (r) => r.name ?? `~${r.k}`, alias: (r) => Number(r.alias ?? -1), type: (r) => r.type, value: (r) => (typeof r.value === 'number' ? r.value : valueText(r.value)), ts: (r) => Number(r.ts ?? 0), rx: (r) => r.rx, n: (r) => r.n }[sort.col];
    rows.sort((a, b) => { const x = key(a); const y = key(b); return (x < y ? -1 : x > y ? 1 : 0) * sort.dir; });
    return rows;
  }
  const cells = (r, open) => {
    const text = valueText(r.value, r.type);
    const flags = (r.isHistorical ? '<span class="flag">historical</span>' : '') + (r.isTransient ? '<span class="flag">transient</span>' : '') + (r.isNull ? '<span class="flag">null</span>' : '');
    return `<td class="c-name">${r.name != null ? esc(r.name) : `<i class="dim">alias ${esc(r.alias)} (unresolved)</i>`}${flags}</td><td class="c-alias">${esc(r.alias ?? '')}</td><td class="c-type">${esc(r.type)}</td>`
      + `<td class="c-val ${valueClass(r.value)}"><span class="val">${esc(text.length > 400 && !open ? `${text.slice(0, 400)} …` : text)}</span><button class="icon rowcopy" data-copyval title="Copy value">⧉</button>${WRITABLE.has(r.type) ? '<button class="icon rowcopy" data-write title="Write a new value to this metric (NCMD / DCMD)">✎</button>' : ''}</td>`
      + `<td class="c-ts" title="${esc(r.ts ?? '')}">${esc(fmtEpoch(r.ts))}</td><td class="c-upd" data-rx="${r.rx}">${ago(r.rx)}</td><td class="c-alias">${r.n}</td><td class="c-props">${esc(propsText(r.props))}</td>`;
  };

  function renderTable() {
    const top = view.scrollTop;
    const rows = sorted();
    const arrow = (c) => (sort.col === c ? (sort.dir > 0 ? ' ▲' : ' ▼') : '');
    const offline = info && info.online === false;
    let html = '';
    if (info && !info.birthSeen && metrics.size) html += '<div class="note warn">No BIRTH has been seen for this on the current connection, so this is only what DATA messages have carried since you connected, and aliases have no names. Use <b>Request rebirth</b> to get the full metric list.</div>';
    if (offline) html += '<div class="note error">Offline: a DEATH was received. The values below are the last ones reported before it.</div>';
    html += `<table class="metrics"><thead><tr><th data-sort="name">Name${arrow('name')}</th><th data-sort="alias">Alias${arrow('alias')}</th><th data-sort="type">Type${arrow('type')}</th><th data-sort="value">Value${arrow('value')}</th><th data-sort="ts">Metric timestamp${arrow('ts')}</th><th data-sort="rx" title="When this client last received the metric. Sparkplug is report-by-exception: an old time means the value has not changed, not that it is stale.">Last reported${arrow('rx')}</th><th data-sort="n" title="How many times this metric has been reported">Reports${arrow('n')}</th><th>Properties</th></tr></thead><tbody>`;
    for (const r of rows.slice(0, MAX_ROWS)) {
      const open = expanded.has(r.k);
      html += `<tr class="m-row${open ? ' open' : ''}${offline ? ' offline' : ''}" data-k="${esc(r.k)}">${cells(r, open)}</tr>`;
      if (open) html += `<tr class="m-exp"><td colspan="8">${metricDetailHtml(shape(r))}</td></tr>`;
    }
    html += '</tbody></table>';
    if (rows.length > MAX_ROWS) html += `<div class="note">Showing the first ${MAX_ROWS} of ${rows.length} — narrow with the filter. Copy table / Copy JSON include every row.</div>`;
    if (!metrics.size) html += '<div class="note">No metrics reported yet.</div>';
    else html += '<div class="note">Sparkplug is report-by-exception: an old “Last reported” time means the value has not changed since then, not that it is stale.</div>';
    view.innerHTML = html;
    view.scrollTop = top;
    $('#spCount').textContent = rows.length === metrics.size ? `${metrics.size} metrics` : `${rows.length} of ${metrics.size} metrics`;
  }

  function applyDelta(list) {
    let needFull = false;
    for (const r of list) {
      const known = metrics.has(r.k);
      metrics.set(r.k, r);
      if (!known || expanded.has(r.k)) { needFull = true; continue; }
      const tr = view.querySelector(`tr.m-row[data-k="${CSS.escape(r.k)}"]`);
      if (!tr) continue;
      tr.innerHTML = cells(r, false);
      tr.classList.add('hot');
      setTimeout(() => tr.classList.remove('hot'), 800);
    }
    const s = document.getSelection();
    if (needFull && !(s && !s.isCollapsed && view.contains(s.anchorNode))) renderTable();
  }

  function select(key) {
    selKey = key; metrics = new Map(); info = null; expanded.clear(); headHtml = '';
    $('#spBody').hidden = false;
    app.send({ t: 'spWatch', key });
    renderTree(); renderHead(); renderTable();
  }

  app.on('batch', (b) => {
    if (!b.sp) return;
    tree = b.sp;
    if (selKey && !find(selKey)) { selKey = null; $('#spBody').hidden = true; }
    renderTree(); renderHead();
  });
  app.on('cleared', () => { tree = { groups: [], hosts: [] }; selKey = null; $('#spBody').hidden = true; main.querySelector('.d-empty').textContent = 'No Sparkplug B traffic seen yet.\nSubscribe to spBv1.0/# (or #) and edge nodes appear here with their live metric values.'; renderTree(); });
  app.on('spEntity', (m) => {
    if (m.key !== selKey) return;
    info = m.info;
    if (m.full) { metrics = new Map(m.metrics.map((r) => [r.k, r])); renderTable(); } else applyDelta(m.metrics);
  });
  setInterval(() => { if (!selKey || !view.offsetParent) return; const now = Date.now(); for (const td of view.querySelectorAll('td.c-upd')) td.textContent = ago(Number(td.dataset.rx), now); }, 1000);

  $('#spTree').addEventListener('click', (e) => { const r = e.target.closest('[data-key]'); if (r) select(r.dataset.key); });
  $('#spFilter').addEventListener('input', (e) => { filter = e.target.value.trim().toLowerCase(); renderTable(); });
  $('#spHead').addEventListener('click', (e) => { const b = e.target.closest('[data-topic]'); if (b && !app.openTopic(b.dataset.topic)) toast('That topic is not in the explorer any more', 'error'); });
  $('#spRebirth').onclick = () => {
    const f = selKey && find(selKey);
    if (!f) return;
    if (confirm(`Publish a rebirth request (NCMD, Node Control/Rebirth = true) to edge node ${f.node.group}/${f.node.node}?\n\nThe node will republish NBIRTH and every DBIRTH.`)) app.send({ t: 'spRebirth', group: f.node.group, node: f.node.node });
  };
  // ----- writes: NCMD for node metrics, DCMD for device metrics -----
  const wd = $('#spWriteDlg');
  const wf = $('#spWriteForm');
  let writing = null;
  const cmdTopic = (ent) => `spBv1.0/${ent.group}/${ent.device != null ? 'DCMD' : 'NCMD'}/${ent.node}${ent.device != null ? `/${ent.device}` : ''}`;
  function writeDoc() {
    const { r } = writing;
    const type = wf.type.value;
    const raw = type === 'Boolean' ? wf.bool.value === 'true' : wf.value.value;
    const numeric = !['Boolean', 'String', 'Text', 'UUID'].includes(type);
    const value = numeric && /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(String(raw).trim()) && Number.isSafeInteger(Math.trunc(Number(raw))) ? Number(raw) : raw;
    const m = { datatype: type, value };
    if (wf.ident.value !== 'alias') m.name = r.name;
    if (wf.ident.value !== 'name') m.alias = r.alias;
    return { metrics: [{ name: m.name, alias: m.alias, datatype: m.datatype, value: m.value }] };
  }
  function openWrite(r) {
    const f = find(selKey);
    if (!f) return;
    writing = { r, ent: f.ent };
    $('#spwTarget').textContent = `${f.ent.group} / ${f.ent.node}${f.ent.device != null ? ` / ${f.ent.device}` : ''}`;
    $('#spwTopic').textContent = cmdTopic(f.ent);
    $('#spwName').textContent = r.name != null ? `${r.name}${r.alias != null ? `  (alias ${r.alias})` : ''}` : `alias ${r.alias} (name unknown)`;
    $('#spwCurrent').textContent = valueText(r.value, r.type);
    wf.ident.value = r.name != null ? 'name' : 'alias';
    wf.ident.options[0].disabled = wf.ident.options[2].disabled = r.name == null;
    wf.ident.options[1].disabled = r.alias == null;
    if (r.alias == null) wf.ident.options[2].disabled = true;
    wf.type.value = r.type;
    const isBool = r.type === 'Boolean';
    wf.bool.hidden = !isBool; wf.value.hidden = isBool;
    if (isBool) wf.bool.value = r.value === true ? 'false' : 'true'; else wf.value.value = r.value == null || typeof r.value === 'object' ? '' : String(r.value);
    $('#spwWarn').textContent = `This publishes a ${f.ent.device != null ? 'DCMD' : 'NCMD'} to live equipment. The edge node decides whether to act on it; if it does, the new value comes back in the next DATA message.`;
    wd.showModal();
    (isBool ? wf.bool : wf.value).focus();
    if (!isBool) wf.value.select();
  }
  wf.type.onchange = () => { const b = wf.type.value === 'Boolean'; wf.bool.hidden = !b; wf.value.hidden = b; };
  $('#spwCancel').onclick = () => wd.close();
  $('#spwEditor').onclick = () => { app.composeSparkplug(cmdTopic(writing.ent), writeDoc()); wd.close(); };
  wf.onsubmit = (e) => {
    e.preventDefault();
    if (app.state.conn.state !== 'connected') return toast('Not connected', 'error');
    return app.send({ t: 'publish', topic: cmdTopic(writing.ent), encoding: 'sparkplug', payload: JSON.stringify(writeDoc()), qos: 0, retain: false, autoTs: true, req: 'spw' });
  };
  app.on('published', (m) => { if (m.req === 'spw' && wd.open) { wd.close(); toast(`Command published to ${cmdTopic(writing.ent)}`); } });
  $('#spCompose').onclick = () => { const f = selKey && find(selKey); if (f) app.composeSparkplug(cmdTopic(f.ent), { metrics: [{ name: '', datatype: 'Boolean', value: true }] }); };

  $('#spCopyTsv').onclick = () => copyText(metricRowsTsv(sorted().map(shape)), 'Metric table copied');
  $('#spCopyJson').onclick = () => copyText(JSON.stringify({ ...info, metrics: sorted().map(shape) }, null, 2), 'JSON copied');
  view.addEventListener('click', (e) => {
    const th = e.target.closest('th[data-sort]');
    if (th) { const c = th.dataset.sort; sort = sort.col === c ? { col: c, dir: -sort.dir } : { col: c, dir: 1 }; return renderTable(); }
    const tr = e.target.closest('tr.m-row');
    if (!tr) return undefined;
    const r = metrics.get(tr.dataset.k);
    if (e.target.closest('[data-copyval]')) return copyText(valueText(r.value), 'Value copied');
    if (e.target.closest('[data-write]')) return openWrite(r);
    const s = document.getSelection();
    if (s && !s.isCollapsed) return undefined;
    if (expanded.has(r.k)) expanded.delete(r.k); else expanded.add(r.k);
    return renderTable();
  });
}
