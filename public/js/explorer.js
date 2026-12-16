// Topics tab: the live topic tree (or flat topic list) with the message viewer beside it.
import { $, esc, fmtCount, VList } from './util.js';
import { Detail } from './detail.js';

const mkNode = (name, path, parent) => ({ name, path, parent, kids: new Map(), sorted: null, open: false, own: null, nTopics: 0, nMsgs: 0, hotAt: 0, depth: 0 });

export function initExplorer(app) {
  let root = mkNode('', '', null);
  let leaves = new Map();
  let flatCache = null;
  let rows = [];
  let mode = 'tree';
  let filter = '';
  let selected = null;
  let watching = null;
  let structureDirty = true;
  let flattenTimer = null;
  let hotTimer = null;

  const detail = new Detail($('#exDetail'), {
    history: true,
    emptyText: 'Connect to a broker, then pick a topic on the left.\nEvery message stays selectable and copyable here.',
    select: (id, forceSp) => app.send({ t: 'getMsg', topic: watching, id, forceSp, req: 'ex' }),
    onLive: (live) => app.send({ t: 'live', live, forceSp: detail.decoder === 'sparkplug' }),
    onDecoder: (d) => app.send({ t: 'live', live: detail.live, forceSp: d === 'sparkplug' }),
    onPublish: (m) => app.toPublish(m),
  });

  const vlist = new VList($('#exTree'), 22, (i) => {
    const n = rows[i];
    const hasKids = n.kids.size > 0;
    const hot = (n.own || !n.open) && Date.now() - n.hotAt < 700;
    let html = mode === 'tree' ? `<span style="width:${n.depth * 14 + 4}px;flex:none"></span><span class="t-caret">${hasKids ? (n.open || filter ? '▾' : '▸') : ''}</span>` : '<span style="width:8px;flex:none"></span>';
    html += `<span class="t-name">${esc(mode === 'tree' ? (n.name === '' ? '(empty)' : n.name) : n.path)}</span>`;
    if (n.own) {
      html += `<span class="t-eq">=</span><span class="t-val k${n.own.kind}">${esc(n.own.preview)}</span>`;
      if (n.own.retain) html += '<span class="t-r" title="Retained">R</span>';
    }
    if (hasKids && mode === 'tree') html += `<span class="t-meta">(${fmtCount(n.nTopics)} topic${n.nTopics === 1 ? '' : 's'}, ${fmtCount(n.nMsgs)} msgs)</span>`;
    if (n.own) html += `<span class="t-cnt">${fmtCount(n.own.count)}</span>`;
    return { html, cls: `${n === selected ? 'sel ' : ''}${hot ? 'hot ' : ''}${hasKids ? '' : 't-leaf'}` };
  });

  function update(row) {
    const [topic, count, ts, size, retain, kind, preview] = row;
    let n = leaves.get(topic);
    if (!n) {
      n = root;
      let path = '';
      const parts = topic.split('/');
      for (let i = 0; i < parts.length; i++) {
        path = i ? `${path}/${parts[i]}` : parts[i];
        let c = n.kids.get(parts[i]);
        if (!c) {
          c = mkNode(parts[i], path, n);
          c.depth = i;
          c.open = i < 1;
          n.kids.set(parts[i], c);
          n.sorted = null;
          structureDirty = true;
        }
        n = c;
      }
      leaves.set(topic, n);
      flatCache = null;
      for (let a = n; a; a = a.parent) a.nTopics++;
      structureDirty = true;
    }
    const delta = count - (n.own ? n.own.count : 0);
    n.own = { count, ts, size, retain, kind, preview };
    const now = Date.now();
    for (let a = n; a; a = a.parent) { a.nMsgs += delta; a.hotAt = now; }
  }

  const kids = (n) => (n.sorted ||= [...n.kids.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)));

  function flatten() {
    flattenTimer = null;
    structureDirty = false;
    rows = [];
    if (mode === 'flat') {
      flatCache ||= [...leaves.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
      rows = filter ? flatCache.filter((n) => n.path.toLowerCase().includes(filter)) : flatCache;
    } else {
      const mark = (n) => {
        let m = !!n.own && n.path.toLowerCase().includes(filter);
        for (const c of n.kids.values()) if (mark(c)) m = true;
        n.match = m;
        return m;
      };
      if (filter) mark(root);
      const walk = (n) => {
        for (const c of kids(n)) {
          if (filter && !c.match) continue;
          rows.push(c);
          if (c.kids.size && (c.open || filter)) walk(c);
        }
      };
      walk(root);
    }
    vlist.setCount(rows.length);
    $('#exCount').textContent = filter ? `${rows.length} shown of ${leaves.size} topics` : `${leaves.size} topics`;
  }
  function refresh(force) {
    if (force) { clearTimeout(flattenTimer); return flatten(); }
    if (structureDirty || filter) { flattenTimer ||= setTimeout(flatten, 150); } else vlist.invalidate();
    hotTimer ||= setTimeout(() => { hotTimer = null; vlist.invalidate(); }, 750);
    return undefined;
  }

  function select(n) {
    selected = n;
    if (n.own) {
      watching = n.path;
      app.send({ t: 'watch', topic: n.path, live: true, forceSp: detail.decoder === 'sparkplug' });
    } else {
      watching = null;
      app.send({ t: 'watch', topic: null });
      detail.clear(`${n.path}/\n${n.nTopics} topic${n.nTopics === 1 ? '' : 's'} below this branch · ${n.nMsgs} messages\n\nPick a topic that carries a value to inspect it.`);
    }
    vlist.invalidate();
  }

  const tree = $('#exTree');
  tree.addEventListener('click', (e) => {
    const i = vlist.indexAt(e.target);
    if (i < 0) return;
    const n = rows[i];
    if (mode === 'tree' && n.kids.size && (e.target.closest('.t-caret') || !n.own || n === selected)) { n.open = !n.open; structureDirty = true; }
    if (!e.target.closest('.t-caret')) select(n);
    refresh(true);
  });
  tree.addEventListener('keydown', (e) => {
    const i = rows.indexOf(selected);
    let next = null;
    if (e.key === 'ArrowDown') next = rows[Math.min(rows.length - 1, i + 1)];
    else if (e.key === 'ArrowUp') next = rows[Math.max(0, i - 1)];
    else if (e.key === 'ArrowRight' && selected && selected.kids.size) { selected.open = true; refresh(true); }
    else if (e.key === 'ArrowLeft' && selected) { if (selected.open && selected.kids.size) { selected.open = false; refresh(true); } else if (selected.parent && selected.parent !== root) next = selected.parent; }
    else return;
    e.preventDefault();
    if (next && next !== selected) { select(next); vlist.scrollTo(rows.indexOf(next)); }
  });
  $('#exFilter').addEventListener('input', (e) => { filter = e.target.value.trim().toLowerCase(); refresh(true); });
  $('#exMode').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    mode = b.dataset.mode;
    for (const x of $('#exMode').children) x.classList.toggle('on', x === b);
    $('#exExpand').disabled = $('#exCollapse').disabled = mode === 'flat';
    refresh(true);
  });
  const setAll = (open) => { const walk = (n) => { for (const c of n.kids.values()) { c.open = open; walk(c); } }; walk(root); refresh(true); };
  $('#exExpand').onclick = () => setAll(true);
  $('#exCollapse').onclick = () => setAll(false);

  function reset() {
    root = mkNode('', '', null); leaves = new Map(); flatCache = null; rows = []; selected = null; watching = null;
    detail.clear('Connect to a broker, then pick a topic on the left.\nEvery message stays selectable and copyable here.');
    refresh(true);
  }
  app.on('cleared', reset);
  app.on('batch', (b) => { if (b.topics) { for (const r of b.topics) update(r); refresh(); } });
  app.on('detail', (d) => { if (d.topic === watching) detail.setTopic(d.topic, d.count, d.history, d.msg); });
  app.on('detailUpdate', (d) => { if (d.topic === watching) detail.addHistory(d.count, d.metas, d.msg); });
  app.on('msg', (m) => { if (m.req === 'ex' && m.topic === watching) detail.show(m.msg); });
  app.on('tab', (name) => { if (name === 'explorer') refresh(true); });

  app.topicList = () => [...leaves.keys()];
  // Latest value rows for every topic under a prefix, e.g. '$SYS/'.
  app.topicsUnder = (prefix) => { const out = []; for (const [t, n] of leaves) if (n.own && t.startsWith(prefix)) out.push([t, n.own]); return out; };
  // Jump to a topic from another tab.
  app.openTopic = (topic) => {
    const n = leaves.get(topic);
    if (!n) return false;
    for (let a = n.parent; a; a = a.parent) a.open = true;
    filter = ''; $('#exFilter').value = '';
    app.showTab('explorer');
    select(n);
    flatten();
    vlist.scrollTo(rows.indexOf(n));
    return true;
  };
}
