// Publish tab: send a message and keep a history of what was sent.
import { $, esc, fmtTime, toast } from './util.js';

export function initPublish(app) {
  let qos = 0;
  let retain = false;
  let history = [];
  try { history = JSON.parse(localStorage.getItem('pub.history') || '[]'); } catch (e) { history = []; }
  let pending = null;

  const setQos = (q) => { qos = q; for (const b of $('#pubQos').children) b.classList.toggle('on', Number(b.dataset.qos) === q); };
  const setRetain = (r) => { retain = r; $('#pubRetain').classList.toggle('on', r); };
  $('#pubQos').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setQos(Number(b.dataset.qos)); });
  $('#pubRetain').onclick = () => setRetain(!retain);

  function renderHist() {
    $('#pubHist').innerHTML = history.length ? history.map((h, i) => `<div class="ph-row" data-i="${i}" title="Click to load"><span>${fmtTime(h.ts)}</span><span>${esc(h.topic)}</span><span>QoS ${h.qos}${h.retain ? ' · R' : ''}</span><span class="p">${esc(h.payload.slice(0, 200))}</span></div>`).join('')
      : '<div class="dim" style="padding:8px">Nothing published yet.</div>';
  }
  const info = () => { $('#pubInfo').textContent = `${new Blob([$('#pubPayload').value]).size} characters`; };
  $('#pubPayload').addEventListener('input', info);

  $('#pubSend').onclick = () => {
    const topic = $('#pubTopic').value.trim();
    if (!topic) return toast('Enter a topic', 'error');
    if (/[#+]/.test(topic)) return toast('A publish topic cannot contain the wildcards # or +', 'error');
    pending = { ts: Date.now(), topic, payload: $('#pubPayload').value, encoding: $('#pubEnc').value, qos, retain };
    app.send({ t: 'publish', ...pending, req: 'pub' });
    return undefined;
  };
  app.on('published', () => {
    if (!pending) return;
    history.unshift(pending); history = history.slice(0, 50); pending = null;
    localStorage.setItem('pub.history', JSON.stringify(history));
    renderHist();
    toast('Published');
  });
  $('#pubFormat').onclick = () => { try { $('#pubPayload').value = JSON.stringify(JSON.parse($('#pubPayload').value), null, 2); info(); } catch (e) { toast(`Not valid JSON: ${e.message}`, 'error'); } };
  $('#pubHist').addEventListener('click', (e) => {
    const r = e.target.closest('.ph-row'); if (!r) return;
    const h = history[Number(r.dataset.i)];
    $('#pubTopic').value = h.topic; $('#pubPayload').value = h.payload; $('#pubEnc').value = h.encoding; setQos(h.qos); setRetain(h.retain); info();
  });
  $('#pubHistClear').onclick = () => { history = []; localStorage.removeItem('pub.history'); renderHist(); };
  $('#pubTopic').addEventListener('focus', () => { $('#pubTopics').innerHTML = (app.topicList ? app.topicList() : []).slice(0, 500).map((t) => `<option value="${esc(t)}">`).join(''); });

  // "To Publish" from a message viewer.
  app.toPublish = (m) => {
    $('#pubTopic').value = m.topic;
    if (m._text != null) { $('#pubEnc').value = 'text'; $('#pubPayload').value = m._text; } else { $('#pubEnc').value = 'base64'; $('#pubPayload').value = m.b64; }
    setQos(m.qos); setRetain(false); info();
    app.showTab('publish');
  };
  renderHist(); info();
}
