// Publish tab: payload editor (text/JSON, Sparkplug B, hex, base64), saved messages, publish history.
import { $, esc, fmtTime, fmtBytes, toast } from './util.js';

const SCALARS = ['Int8', 'Int16', 'Int32', 'Int64', 'UInt8', 'UInt16', 'UInt32', 'UInt64', 'Float', 'Double', 'Boolean', 'String', 'DateTime', 'Text', 'UUID'];
const TEXTUAL = new Set(['String', 'Text', 'UUID']);
const SP_TYPES = ['NCMD', 'DCMD', 'NDATA', 'DDATA', 'NBIRTH', 'DBIRTH', 'NDEATH', 'DDEATH'];
const typeName = (m) => { const t = m.datatype ?? m.type; return SCALARS.find((s) => s.toLowerCase() === String(t).toLowerCase()) || null; };

export function initPublish(app) {
  const topicEl = $('#pubTopic');
  const payEl = $('#pubPayload');
  const encEl = $('#pubEnc');
  const infoEl = $('#pubInfo');
  let qos = 0;
  let retain = false;
  let history = [];
  let snippets = [];
  let current = null; // id of the loaded saved message
  let pending = null;
  let checkTimer = null;
  let checkReq = 0;
  let extras = []; // per-row fields the row editor does not show (timestamp, properties…)
  try { history = JSON.parse(localStorage.getItem('pub.history') || '[]'); } catch (e) { history = []; }

  const setQos = (q) => { qos = q; for (const b of $('#pubQos').children) b.classList.toggle('on', Number(b.dataset.qos) === q); };
  const setRetain = (r) => { retain = r; $('#pubRetain').classList.toggle('on', r); };
  $('#pubQos').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setQos(Number(b.dataset.qos)); });
  $('#pubRetain').onclick = () => setRetain(!retain);

  const state = () => ({ topic: topicEl.value.trim(), payload: payEl.value, encoding: encEl.value, qos, retain, autoTs: $('#pubAutoTs').checked });
  function load(s) {
    topicEl.value = s.topic || ''; payEl.value = s.payload ?? ''; encEl.value = s.encoding || 'text';
    setQos(s.qos || 0); setRetain(!!s.retain); $('#pubAutoTs').checked = s.autoTs !== false;
    modeChanged(); topicToBuilder();
  }

  // ----- validity / size line -----
  function setInfo(text, cls) { infoEl.textContent = text; infoEl.className = cls || 'dim'; }
  function check() {
    const text = payEl.value;
    const enc = encEl.value;
    if (enc === 'sparkplug') {
      clearTimeout(checkTimer);
      checkTimer = setTimeout(() => app.send({ t: 'spCheck', payload: payEl.value, autoTs: $('#pubAutoTs').checked, req: ++checkReq }), 250);
    } else if (enc === 'hex') {
      const hex = text.replace(/[\s,]|0x/g, '');
      if (/^([0-9a-fA-F]{2})*$/.test(hex)) setInfo(`${hex.length / 2} bytes`, 'good'); else setInfo('Not valid hex (pairs of 0-9 a-f; spaces, commas and 0x are ignored)', 'bad');
    } else if (enc === 'base64') {
      try { setInfo(`${atob(text.replace(/\s/g, '')).length} bytes`, 'good'); } catch (e) { setInfo('Not valid base64', 'bad'); }
    } else {
      const size = fmtBytes(new Blob([text]).size);
      const t = text.trim();
      if (t.startsWith('{') || t.startsWith('[')) {
        try { JSON.parse(t); setInfo(`Valid JSON · ${size}`, 'good'); } catch (e) { setInfo(`Invalid JSON: ${e.message} · ${size}`, 'bad'); }
      } else setInfo(size);
    }
  }
  app.on('spChecked', (m) => { if (m.req === checkReq && encEl.value === 'sparkplug') { if (m.ok) setInfo(`Valid Sparkplug B · encodes to ${m.size} bytes`, 'good'); else setInfo(m.error, 'bad'); } });

  // ----- Sparkplug helpers: topic builder + metric rows, both kept in step with the JSON -----
  function modeChanged() {
    const sp = encEl.value === 'sparkplug';
    $('#pubSp').hidden = !sp;
    $('#pubAutoTsWrap').hidden = !sp;
    $('#pubFormat').hidden = $('#pubMinify').hidden = encEl.value === 'hex' || encEl.value === 'base64';
    if (sp) {
      if (!payEl.value.trim()) payEl.value = JSON.stringify({ metrics: [{ name: '', datatype: 'Boolean', value: true }] }, null, 2);
      jsonToRows();
    }
    check();
  }
  function builderToTopic() {
    const type = $('#spbType').value;
    const dev = type.startsWith('D') ? $('#spbDevice').value.trim() : '';
    $('#spbDevice').disabled = !type.startsWith('D');
    topicEl.value = `spBv1.0/${$('#spbGroup').value.trim()}/${type}/${$('#spbNode').value.trim()}${dev ? `/${dev}` : ''}`;
  }
  function topicToBuilder() {
    const p = topicEl.value.trim().split('/');
    if (p[0] !== 'spBv1.0' || !SP_TYPES.includes(p[2])) return;
    $('#spbGroup').value = p[1] || ''; $('#spbType').value = p[2]; $('#spbNode').value = p[3] || ''; $('#spbDevice').value = p.slice(4).join('/');
    $('#spbDevice').disabled = !p[2].startsWith('D');
  }
  for (const id of ['#spbGroup', '#spbType', '#spbNode', '#spbDevice']) $(id).addEventListener('input', builderToTopic);
  topicEl.addEventListener('input', topicToBuilder);

  const valueCell = (type, v) => (type === 'Boolean'
    ? `<select class="v"><option${v === true ? ' selected' : ''}>true</option><option${v === true ? '' : ' selected'}>false</option></select>`
    : `<input class="v" value="${esc(v ?? '')}" placeholder="${TEXTUAL.has(type) ? 'text' : 'number — blank sends null'}">`);
  function jsonToRows() {
    let doc = null;
    try { doc = JSON.parse(payEl.value); } catch (e) { /* shown by check() */ }
    const rows = $('#spbRows');
    const ms = doc && Array.isArray(doc.metrics) ? doc.metrics : null;
    const simple = ms && ms.every((m) => m && typeof m === 'object' && typeName(m) && (m.value === null || typeof m.value !== 'object'));
    $('#spbAdd').disabled = !simple;
    if (!simple) {
      rows.innerHTML = '';
      $('#spbNote').textContent = ms ? 'This payload has arrays, datasets, templates or other values the row editor cannot show — edit the JSON below.' : 'Fix the JSON below to use the row editor.';
      return;
    }
    $('#spbNote').textContent = '';
    extras = ms.map((m) => { const { name, alias, datatype, type, value, ...rest } = m; return rest; });
    rows.innerHTML = ms.map((m, i) => `<div class="spb-row" data-i="${i}"><input class="n" value="${esc(m.name ?? '')}" placeholder="Metric name"><input class="a" value="${esc(m.alias ?? '')}" placeholder="alias"><select class="t">${SCALARS.map((s) => `<option${s === typeName(m) ? ' selected' : ''}>${s}</option>`).join('')}</select>${valueCell(typeName(m), m.value)}<button class="icon" data-del title="Remove metric">✕</button></div>`).join('');
  }
  function rowsToJson() {
    let doc = {};
    try { const d = JSON.parse(payEl.value); if (d && typeof d === 'object' && !Array.isArray(d)) doc = d; } catch (e) { /* start clean */ }
    doc.metrics = [...$('#spbRows').children].map((row, i) => {
      const type = row.querySelector('.t').value;
      const raw = row.querySelector('.v').value;
      let value;
      if (type === 'Boolean') value = raw === 'true';
      else if (TEXTUAL.has(type)) value = raw;
      else if (raw.trim() === '') value = null;
      else value = /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(raw.trim()) && (raw.includes('.') || /e/i.test(raw) || Number.isSafeInteger(Number(raw))) ? Number(raw) : raw.trim();
      const m = {};
      const name = row.querySelector('.n').value;
      const alias = row.querySelector('.a').value.trim();
      if (name !== '') m.name = name;
      if (alias !== '') m.alias = /^\d+$/.test(alias) && Number.isSafeInteger(Number(alias)) ? Number(alias) : alias;
      m.datatype = type; m.value = value;
      return { ...m, ...(extras[i] || {}) };
    });
    payEl.value = JSON.stringify(doc, null, 2);
    check();
  }
  $('#spbRows').addEventListener('input', (e) => {
    if (e.target.classList.contains('t')) { // datatype changed: swap the value control
      const row = e.target.closest('.spb-row');
      const old = row.querySelector('.v');
      const tmp = document.createElement('span');
      tmp.innerHTML = valueCell(e.target.value, e.target.value === 'Boolean' ? true : (old.tagName === 'SELECT' ? '' : old.value));
      old.replaceWith(tmp.firstChild);
    }
    rowsToJson();
  });
  $('#spbRows').addEventListener('click', (e) => { const b = e.target.closest('[data-del]'); if (b) { const row = b.closest('.spb-row'); extras.splice([...row.parentNode.children].indexOf(row), 1); row.remove(); rowsToJson(); } });
  $('#spbAdd').onclick = () => { rowsToJson(); const d = JSON.parse(payEl.value); d.metrics.push({ name: '', datatype: 'Double', value: 0 }); payEl.value = JSON.stringify(d, null, 2); jsonToRows(); check(); const rows = $('#spbRows'); rows.lastChild.querySelector('.n').focus(); rows.scrollTop = rows.scrollHeight; };
  payEl.addEventListener('input', () => { if (encEl.value === 'sparkplug') jsonToRows(); check(); });
  encEl.addEventListener('change', modeChanged);
  $('#pubAutoTs').addEventListener('change', check);
  $('#pubFormat').onclick = () => { try { payEl.value = JSON.stringify(JSON.parse(payEl.value), null, 2); check(); } catch (e) { toast(`Not valid JSON: ${e.message}`, 'error'); } };
  $('#pubMinify').onclick = () => { try { payEl.value = JSON.stringify(JSON.parse(payEl.value)); check(); } catch (e) { toast(`Not valid JSON: ${e.message}`, 'error'); } };

  // ----- publish + history -----
  function publish(s, viaSnippet) {
    if (!s.topic) return toast('Enter a topic', 'error');
    if (/[#+]/.test(s.topic)) return toast('A publish topic cannot contain the wildcards # or +', 'error');
    if (app.state.conn.state !== 'connected') return toast('Not connected', 'error');
    pending = { ts: Date.now(), ...s, label: viaSnippet || null };
    return app.send({ t: 'publish', ...s, req: 'pub' });
  }
  $('#pubSend').onclick = () => publish(state());
  payEl.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) publish(state()); });
  app.on('published', (m) => {
    if (m.req !== 'pub' || !pending) return;
    history.unshift(pending); history = history.slice(0, 50);
    toast(pending.label ? `Published "${pending.label}"` : 'Published');
    pending = null;
    localStorage.setItem('pub.history', JSON.stringify(history));
    renderHist();
  });
  function renderHist() {
    $('#pubHist').innerHTML = history.length ? history.map((h, i) => `<div class="ph-row" data-i="${i}" title="Click to load into the editor"><span>${fmtTime(h.ts)}</span><span>${esc(h.topic)}</span><span>QoS ${h.qos}${h.retain ? ' · R' : ''}${h.encoding !== 'text' ? ` · ${esc(h.encoding)}` : ''}</span><span class="p">${esc(String(h.payload).replace(/\s+/g, ' ').slice(0, 200))}</span></div>`).join('')
      : '<div class="dim" style="padding:8px">Nothing published yet.</div>';
  }
  $('#pubHist').addEventListener('click', (e) => { const r = e.target.closest('.ph-row'); if (r) load(history[Number(r.dataset.i)]); });
  $('#pubHistClear').onclick = () => { history = []; localStorage.removeItem('pub.history'); renderHist(); };
  topicEl.addEventListener('focus', () => { $('#pubTopics').innerHTML = (app.topicList ? app.topicList() : []).slice(0, 500).map((t) => `<option value="${esc(t)}">`).join(''); });

  // ----- saved messages -----
  function renderSnippets() {
    if (!snippets.some((s) => s.id === current)) current = null;
    $('#snUpdate').disabled = $('#snDelete').disabled = !current;
    $('#snList').innerHTML = snippets.length ? snippets.map((s) => `<div class="sn${s.id === current ? ' sel' : ''}" data-id="${esc(s.id)}" title="Click to load into the editor"><span class="nm">${esc(s.name)}<small>${esc(s.topic || '(no topic)')}${s.encoding !== 'text' ? ` · ${esc(s.encoding)}` : ''}${s.retain ? ' · retained' : ''}</small></span><button data-send title="Publish this message now">▶ Send</button></div>`).join('')
      : '<div class="dim" style="padding:10px">No saved messages. Set up a topic and payload on the right, then “Save current…”.</div>';
  }
  app.on('snippets', (m) => { snippets = m.snippets || []; renderSnippets(); });
  app.on('snippetSaved', (m) => { current = m.id; renderSnippets(); toast('Saved'); });
  $('#snList').addEventListener('click', (e) => {
    const row = e.target.closest('.sn'); if (!row) return;
    const s = snippets.find((x) => x.id === row.dataset.id);
    if (e.target.closest('[data-send]')) return publish({ topic: s.topic, payload: s.payload, encoding: s.encoding, qos: s.qos, retain: s.retain, autoTs: s.autoTs }, s.name);
    current = s.id; load(s); return renderSnippets();
  });
  $('#snSave').onclick = () => { const name = prompt('Name for this saved message:', state().topic); if (name) app.send({ t: 'saveSnippet', snippet: { ...state(), name } }); };
  $('#snUpdate').onclick = () => { const s = snippets.find((x) => x.id === current); if (s) app.send({ t: 'saveSnippet', snippet: { ...state(), id: s.id, name: s.name } }); };
  $('#snDelete').onclick = () => { const s = snippets.find((x) => x.id === current); if (s && confirm(`Delete the saved message "${s.name}"?`)) app.send({ t: 'deleteSnippet', id: s.id }); };

  // ----- entry points from other tabs -----
  app.toPublish = (m) => { // "To Publish" from a message viewer
    current = null;
    if (m.sparkplug) {
      const doc = JSON.parse(JSON.stringify(m.sparkplug, (k, v) => (k === 'datatypeId' || k === 'nameFromAlias' || k === 'compressed' ? undefined : v)));
      load({ topic: m.topic, payload: JSON.stringify(doc, null, 2), encoding: 'sparkplug', qos: m.qos, retain: false, autoTs: false });
    } else if (m._text != null) load({ topic: m.topic, payload: m._text, encoding: 'text', qos: m.qos, retain: false });
    else load({ topic: m.topic, payload: m.b64, encoding: 'base64', qos: m.qos, retain: false });
    renderSnippets();
    app.showTab('publish');
  };
  app.composeSparkplug = (topic, doc) => {
    current = null;
    load({ topic, payload: JSON.stringify(doc, null, 2), encoding: 'sparkplug', qos: 0, retain: false, autoTs: true });
    renderSnippets();
    app.showTab('publish');
  };

  renderHist(); renderSnippets(); modeChanged();
}
