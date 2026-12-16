// Broker Status: a readable summary of whatever the broker publishes under $SYS/.
import { $, esc, ago, fmtCount, toast } from './util.js';

// [label, patterns tried in order against the lower-cased topic]
const CARDS = [
  ['Version', [/\/version$/]],
  ['Uptime', [/\/uptime$/]],
  ['Clients connected', [/clients\/connected$/, /connections[/.]count$/, /clients\/active$/]],
  ['Clients total', [/clients\/total$/]],
  ['Clients maximum', [/clients\/maximum$/, /connections[/.]max$/]],
  ['Subscriptions', [/subscriptions\/count$/, /subscriptions[/.]count$/]],
  ['Retained messages', [/retained messages\/count$/, /retained[/.]count$/]],
  ['Messages received', [/[^n]\/messages\/received$/, /messages[/.]received$/]],
  ['Messages sent', [/[^n]\/messages\/sent$/, /messages[/.]sent$/]],
  ['Received per minute', [/load\/messages\/received\/1min$/]],
  ['Sent per minute', [/load\/messages\/sent\/1min$/]],
  ['Bytes received', [/[^d]\/bytes\/received$/, /bytes[/.]received$/]],
  ['Bytes sent', [/[^d]\/bytes\/sent$/, /bytes[/.]sent$/]],
  ['Memory in use', [/heap\/current$/, /memory\/used$/]],
];

function pretty(label, v) {
  const s = String(v).trim();
  const up = s.match(/^(\d+)(\.\d+)?\s*(seconds|s)?$/);
  if (label === 'Uptime' && up) {
    let t = Number(up[1]);
    if (t < 60) return `${t}s`;
    const d = Math.floor(t / 86400); t %= 86400;
    const h = Math.floor(t / 3600); t %= 3600;
    return `${d ? `${d}d ` : ''}${h}h ${Math.floor(t / 60)}m`;
  }
  if (/^-?\d+$/.test(s) && label !== 'Version') return Number(s).toLocaleString();
  if (/^-?\d+\.\d+$/.test(s)) return Number(s).toLocaleString(undefined, { maximumFractionDigits: 2 });
  return s;
}

export function initStatus(app) {
  let filter = '';
  const subscribed = () => app.state.subs.some((s) => s.filter === '$SYS/#');

  function render() {
    if (!$('#tab-status').classList.contains('on')) return;
    const rows = app.topicsUnder('$SYS/').sort((a, b) => (a[0] < b[0] ? -1 : 1));
    const btn = $('#sysSub');
    btn.textContent = subscribed() ? 'Unsubscribe from $SYS/#' : 'Subscribe to $SYS/#';
    btn.classList.toggle('primary', !subscribed());
    const versionRow = rows.find(([t]) => /\/version$/i.test(t));
    const kind = versionRow && /mosquitto/i.test(versionRow[1].preview) ? 'Mosquitto' : versionRow && /hivemq/i.test(versionRow[1].preview) ? 'HiveMQ'
      : rows.some(([t]) => t.startsWith('$SYS/brokers/')) ? 'EMQX' : rows.length ? 'unrecognised broker' : '';
    $('#sysInfo').textContent = rows.length ? `${rows.length} $SYS topics · ${kind}`
      : app.state.conn.state !== 'connected' ? 'Connect to a broker first.'
        : subscribed() ? 'Subscribed, but nothing has arrived. The broker may not publish $SYS topics, or this user may not be allowed to read them.'
          : 'The wildcard # does not include $SYS topics — subscribe to $SYS/# to see broker statistics.';

    let cards = '';
    for (const [label, patterns] of CARDS) {
      let hit = null;
      for (const re of patterns) {
        const m = rows.filter(([t]) => re.test(t.toLowerCase())).sort((a, b) => a[0].length - b[0].length)[0];
        if (m) { hit = m; break; }
      }
      if (hit) cards += `<div class="card" title="${esc(hit[0])}"><b>${label}</b><span>${esc(pretty(label, hit[1].preview))}</span><small>${esc(hit[0].slice(5))}</small></div>`;
    }
    $('#sysCards').innerHTML = cards;

    const s = document.getSelection();
    if (s && !s.isCollapsed && $('#sysTable').contains(s.anchorNode)) return;
    const now = Date.now();
    const shown = filter ? rows.filter(([t, o]) => t.toLowerCase().includes(filter) || String(o.preview).toLowerCase().includes(filter)) : rows;
    const top = $('#sysTable').scrollTop;
    $('#sysTable').innerHTML = shown.map(([t, o]) => `<div class="sys-row" data-topic="${esc(t)}" title="Open in the Topics tab"><span class="t">${esc(t.slice(5))}</span><span class="v">${esc(o.preview)}</span><span class="u">${fmtCount(o.count)} · ${ago(o.ts, now)}</span></div>`).join('');
    $('#sysTable').scrollTop = top;
  }

  $('#sysSub').onclick = () => {
    if (app.state.conn.state !== 'connected') return toast('Not connected', 'error');
    return app.send(subscribed() ? { t: 'unsubscribe', filter: '$SYS/#' } : { t: 'subscribe', filter: '$SYS/#', qos: 0 });
  };
  $('#sysFilter').addEventListener('input', (e) => { filter = e.target.value.trim().toLowerCase(); render(); });
  $('#sysTable').addEventListener('click', (e) => { const r = e.target.closest('[data-topic]'); const s = document.getSelection(); if (r && !(s && !s.isCollapsed)) app.openTopic(r.dataset.topic); });
  app.on('tab', render);
  app.on('subs', () => setTimeout(render, 0));
  app.on('conn', () => setTimeout(render, 0));
  app.on('cleared', () => setTimeout(render, 0));
  setInterval(render, 1000);
}
