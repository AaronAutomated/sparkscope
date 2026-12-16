// Subscribe tab: manage subscriptions and watch the raw message stream in arrival order.
import { $, esc, fmtTime, fmtBytes, VList, toast } from './util.js';
import { Detail } from './detail.js';

const MAX = 20000;

export function initStream(app) {
  let all = [];
  let shown = all;
  let filter = '';
  let paused = false;
  let skipped = 0;
  let qos = 0;
  let selId = null;
  let selTopic = null;

  const detail = new Detail($('#stDetail'), {
    emptyText: 'Click a message in the table to inspect it.',
    select: (id, forceSp) => app.send({ t: 'getMsg', topic: selTopic, id, forceSp, req: 'st' }),
    onPublish: (m) => app.toPublish(m),
  });
  const matches = (r) => r[1].toLowerCase().includes(filter) || String(r[7]).toLowerCase().includes(filter);

  const listEl = $('#stList');
  const vlist = new VList(listEl, 22, (i) => {
    const [id, topic, ts, size, q, retain, kind, preview] = shown[i];
    return {
      cls: id === selId ? 'sel' : '',
      html: `<span class="st-id">${id}</span><span class="st-time">${fmtTime(ts)}</span><span class="st-topic" title="${esc(topic)}">${esc(topic)}</span><span class="st-qos">${q}${retain ? ' <span class="t-r">R</span>' : ''}</span><span class="st-size">${fmtBytes(size)}</span><span class="st-prev t-val k${kind}">${esc(preview)}</span>`,
    };
  });
  vlist.stick = true;

  function setAuto(on) { vlist.stick = on; $('#stAuto').classList.toggle('on', on); if (on) vlist.invalidate(); }
  function count() {
    $('#stCount').textContent = `${shown.length}${filter ? ` of ${all.length}` : ''} messages${paused && skipped ? ` · ${skipped} skipped while paused` : ''}`;
  }
  function refilter() { shown = filter ? all.filter(matches) : all; vlist.setCount(shown.length); count(); }

  app.on('batch', (b) => {
    if (!b.stream) return;
    if (paused) { skipped += b.stream.length + (b.dropped || 0); return count(); }
    for (const r of b.stream) { all.push(r); if (filter && matches(r)) shown.push(r); }
    if (all.length > MAX) { all.splice(0, all.length - MAX + 2000); refilter(); } else { vlist.setCount(shown.length); count(); }
  });
  app.on('cleared', () => { all = []; shown = all; selId = null; skipped = 0; detail.clear('Click a message in the table to inspect it.'); vlist.setCount(0); count(); });
  app.on('msg', (m) => { if (m.req === 'st') { if (m.msg) detail.show(m.msg, true); else detail.clear('That message has aged out of the history buffer.\nThe Topics tab still has the latest message for its topic.'); } });
  app.on('tab', (name) => { if (name === 'subscribe') vlist.invalidate(); });

  listEl.addEventListener('click', (e) => {
    const i = vlist.indexAt(e.target);
    if (i < 0) return;
    const r = shown[i];
    selId = r[0]; selTopic = r[1];
    setAuto(false);
    app.send({ t: 'getMsg', topic: selTopic, id: selId, forceSp: detail.decoder === 'sparkplug', req: 'st' });
    vlist.invalidate();
  });
  listEl.addEventListener('wheel', (e) => { if (e.deltaY < 0 && vlist.stick) setAuto(false); }, { passive: true });
  $('#stFilter').addEventListener('input', (e) => { filter = e.target.value.trim().toLowerCase(); refilter(); });
  $('#stAuto').onclick = () => setAuto(!vlist.stick);
  $('#stPause').onclick = () => { paused = !paused; skipped = 0; $('#stPause').classList.toggle('on', paused); $('#stPause').textContent = paused ? 'Resume' : 'Pause'; count(); };
  $('#stClear').onclick = () => { all = []; shown = all; selId = null; vlist.setCount(0); count(); };

  // ----- subscriptions -----
  $('#subQos').addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; qos = Number(b.dataset.qos); for (const x of $('#subQos').children) x.classList.toggle('on', x === b); });
  const add = () => {
    const f = $('#subFilter').value.trim();
    if (!f) return;
    if (app.state.conn.state !== 'connected') toast('Not connected — the subscription will be made when the connection is up');
    app.send({ t: 'subscribe', filter: f, qos });
    $('#subFilter').value = '';
  };
  $('#subAdd').onclick = add;
  $('#subFilter').addEventListener('keydown', (e) => { if (e.key === 'Enter') add(); });
  app.on('subs', (m) => {
    app.state.subs = m.subs;
    $('#subList').innerHTML = m.subs.length ? m.subs.map((s) => `<div class="sub" title="${esc(s.error || s.state)}"><span class="dot ${s.state}"></span><span class="f">${esc(s.filter)}</span><small>QoS ${s.qos}${s.state === 'failed' ? ' · failed' : s.state === 'pending' ? ' · pending' : ''}</small><button class="icon" data-unsub="${esc(s.filter)}" title="Unsubscribe">✕</button></div>`).join('')
      : '<div class="dim" style="padding:8px">No subscriptions. Add a topic filter above — <b>#</b> captures everything.</div>';
  });
  $('#subList').addEventListener('click', (e) => { const b = e.target.closest('[data-unsub]'); if (b) app.send({ t: 'unsubscribe', filter: b.dataset.unsub }); });
}
