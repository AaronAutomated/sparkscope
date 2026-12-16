// App shell: WebSocket link to the server, tabs, toolbar, stats, log, theme.
import { $, $$, esc, fmtTime, fmtBytes, fmtCount, copyText, toast, splitter } from './util.js';
import { initProfiles } from './profiles.js';
import { initExplorer } from './explorer.js';
import { initStream } from './stream.js';
import { initSparkplug } from './spview.js';
import { initPublish } from './publish.js';
import { initStatus } from './status.js';

const handlers = {};
let ws = null;
const app = {
  state: { profiles: [], conn: { state: 'disconnected' }, subs: [], stats: {} },
  on(type, fn) { (handlers[type] ||= []).push(fn); },
  send(obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); },
  showTab(name) {
    for (const b of $$('#tabs button')) b.classList.toggle('on', b.dataset.tab === name);
    for (const s of $$('main .tab')) s.classList.toggle('on', s.id === `tab-${name}`);
    localStorage.setItem('tab', name);
    emit('tab', name);
  },
};
function emit(type, data) { for (const fn of handlers[type] || []) fn(data); }

function connectWs() {
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws${location.search}`);
  ws.onopen = () => { $('#offline').hidden = true; };
  ws.onmessage = (e) => { const m = JSON.parse(e.data); emit(m.t, m); };
  ws.onclose = () => { $('#offline').hidden = false; setTimeout(connectWs, 1500); };
}

// ----- tabs, theme -----
$('#tabs').addEventListener('click', (e) => { const b = e.target.closest('button[data-tab]'); if (b) app.showTab(b.dataset.tab); });
const setTheme = (t) => { document.documentElement.dataset.theme = t; localStorage.setItem('theme', t); };
setTheme(localStorage.getItem('theme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
$('#btnTheme').onclick = () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
$('#btnClear').onclick = () => { if (confirm('Discard every captured message and topic?')) app.send({ t: 'clear' }); };

// ----- stats -----
function renderStats(s) {
  app.state.stats = s;
  $('#stats').textContent = `${fmtCount(s.topics)} topics · ${fmtCount(s.total)} msgs · ${s.rate} msg/s · ${fmtBytes(s.byteRate)}/s · ${fmtBytes(s.bytes)} held`;
}
app.on('stats', (m) => renderStats(m.stats));

// ----- log -----
const logEl = $('#logList');
const logLines = [];
function addLog(entry) {
  logLines.push(entry);
  const atBottom = logEl.scrollTop + logEl.clientHeight >= logEl.scrollHeight - 30;
  const div = document.createElement('div');
  div.className = `lg-${entry.level}`;
  div.innerHTML = `<span class="lg-ts">${fmtTime(entry.ts)}</span>${esc(entry.text)}`;
  logEl.appendChild(div);
  if (logEl.childElementCount > 2000) logEl.firstChild.remove();
  if (atBottom) logEl.scrollTop = logEl.scrollHeight;
}
app.on('log', (m) => addLog(m.entry));
$('#logCopy').onclick = () => copyText(logLines.map((l) => `${new Date(l.ts).toISOString()} ${l.level.toUpperCase()} ${l.text}`).join('\n'), 'Log copied');
app.on('toast', (m) => toast(m.text, m.level));

app.on('init', (m) => {
  logEl.innerHTML = ''; logLines.length = 0;
  for (const l of m.logs || []) addLog(l);
  renderStats(m.stats);
  emit('profiles', m);
  emit('conn', m);
  emit('subs', m);
  emit('snippets', m);
});

for (const [h, t, key, axis] of [['#exSplit', '#exLeft', 'ex', 'x'], ['#subSplit', '#subLeft', 'sub', 'x'], ['#spSplit', '#spLeft', 'sp', 'x'], ['#pubSplit', '#pubLeft', 'pub', 'x'], ['#stSplit', '#stList', 'st', 'y']]) {
  splitter($(h), $(t), { key, axis, min: axis === 'x' ? 200 : 80 });
}

initProfiles(app);
initExplorer(app);
initStream(app);
initSparkplug(app);
initPublish(app);
initStatus(app);
app.showTab(localStorage.getItem('tab') || 'explorer');
connectWs();
