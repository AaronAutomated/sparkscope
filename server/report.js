'use strict';
// Diagnostic report: one structured snapshot of the connection, every Sparkplug edge node
// and device seen, and the health findings against them. The command line, the MCP server
// and the "Copy diagnostics" button all produce this same document.

const { version } = require('../package.json');
const { parseTopic } = require('./sparkplug');
const { KIND } = require('./store');

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
const SEVERITY = { error: 0, warn: 1, info: 2 };
const KIND_NAME = { [KIND.TEXT]: 'text', [KIND.JSON]: 'json', [KIND.BINARY]: 'binary', [KIND.SPARKPLUG]: 'sparkplug', [KIND.EMPTY]: 'empty' };

function finding(i) {
  return { code: i.code, severity: i.level, text: i.text, count: i.count, lastSeenAt: iso(i.at) };
}

function metricRow(m) {
  const out = { name: m.name, type: m.type, value: m.value ?? null };
  if (m.name == null) { delete out.name; out.alias = m.alias; out.unresolved = true; } else if (m.alias != null) out.alias = m.alias;
  if (m.ts != null) out.timestamp = m.ts;
  out.receivedAt = iso(m.rx);
  out.updates = m.n;
  if (m.isNull) out.isNull = true;
  if (m.isHistorical) out.isHistorical = true;
  if (m.isTransient) out.isTransient = true;
  if (m.props) out.properties = m.props;
  return out;
}

// Metrics of one entity, optionally filtered by a case-insensitive substring of the name.
function metricRows(entity, { filter = '', limit = 0 } = {}) {
  const needle = String(filter || '').toLowerCase();
  let rows = [...entity.metrics.values()];
  if (needle) rows = rows.filter((m) => String(m.name ?? `alias:${m.alias}`).toLowerCase().includes(needle));
  const total = rows.length;
  if (limit && rows.length > limit) rows = rows.slice(0, limit);
  return { total, metrics: rows.map(metricRow) };
}

function entityRow(e) {
  return {
    online: e.online, birthSeen: e.birthSeen, birthAt: iso(e.birthAt), deathAt: iso(e.deathAt),
    lastMessageAt: iso(e.lastAt), lastMessageType: e.lastType, messageCounts: { ...e.counts }, metricCount: e.metrics.size,
  };
}

function nodeRow(n, { metrics = false } = {}) {
  const out = {
    group: n.group, node: n.node, ...entityRow(n), bdSeq: n.bdSeq, lastSeq: n.lastSeq, sequenceGaps: n.seqGaps,
    findings: [...n.issues.values()].sort((a, b) => SEVERITY[a.level] - SEVERITY[b.level]).map(finding),
    devices: [...n.devices.values()].map((d) => {
      const row = { device: d.device, ...entityRow(d) };
      if (metrics) row.metrics = metricRows(d).metrics;
      return row;
    }),
  };
  if (metrics) out.metrics = metricRows(n).metrics;
  return out;
}

// sp: SparkplugState, store: Store, conn: { state, url, name, clientId, since, error }, subs: [{ filter, qos, state, error }].
function buildReport({ sp, store, conn, subs = [], metrics = false, startedAt = null }) {
  const nodes = [...sp.nodes.values()].map((n) => nodeRow(n, { metrics }));
  const counts = { error: 0, warn: 0, info: 0 };
  let devices = 0;
  let online = 0;
  let offline = 0;
  const withoutBirth = nodes.filter((n) => !n.birthSeen).length;
  for (const n of nodes) {
    devices += n.devices.length;
    for (const e of [n, ...n.devices]) { if (e.online === true) online++; else if (e.online === false) offline++; }
    for (const f of n.findings) counts[f.severity] = (counts[f.severity] || 0) + 1;
  }
  const notes = [];
  if (conn.state !== 'connected') notes.push(`The client is ${conn.state}${conn.error ? ` (${conn.error})` : ''}; the data below is what was captured earlier.`);
  if (!nodes.length) notes.push('No Sparkplug B traffic was seen. Check that the subscription covers spBv1.0/# and that edge nodes are publishing.');
  if (nodes.some((n) => !n.birthSeen)) notes.push('At least one node has not sent an NBIRTH since this client connected, so its aliases cannot be resolved and birth checks have not run. Request a rebirth to complete the picture.');
  if (nodes.some((n) => n.findings.some((f) => f.code === 'seq'))) notes.push('A sequence gap can also mean this client missed a message (QoS 0, slow link). Confirm against the host before blaming the edge node.');
  const now = Date.now();
  return {
    tool: 'sparkscope', version, generatedAt: iso(now),
    broker: { url: conn.url || null, state: conn.state, profile: conn.name || null, clientId: conn.clientId || null, since: iso(conn.since), error: conn.error || null },
    subscriptions: subs.map((s) => ({ filter: s.filter, qos: s.qos, state: s.state, error: s.error || null })),
    capture: { topics: store.topics.size, messages: store.total, observedSeconds: startedAt ? Math.round((now - startedAt) / 100) / 10 : conn.since && conn.state === 'connected' ? Math.round((now - conn.since) / 100) / 10 : null },
    // healthy is null while a node's NBIRTH has not been seen: the birth checks have not run for it yet.
    summary: { nodes: nodes.length, devices, online, offline, nodesWithoutBirth: withoutBirth, findings: counts, healthy: counts.error || counts.warn ? false : withoutBirth || !nodes.length ? null : true },
    hostApplications: [...sp.hosts.values()].map((h) => ({ host: h.host, online: h.online, timestamp: h.timestamp ?? null, lastSeenAt: iso(h.lastAt) })),
    nodes,
    notes,
  };
}

// Plain-text form for pasting into a ticket, an email or an AI assistant: a readable summary
// followed by the full report as JSON.
function reportText(r) {
  const lines = [];
  const f = r.summary.findings;
  lines.push(`Sparkscope ${r.version} diagnostic report, ${r.generatedAt}`);
  lines.push(`Broker: ${r.broker.url || '(none)'} (${r.broker.state}${r.broker.error ? `, ${r.broker.error}` : ''})`);
  lines.push(`Subscriptions: ${r.subscriptions.map((s) => `${s.filter}${s.state === 'active' ? '' : ` [${s.state}]`}`).join(', ') || '(none)'}`);
  lines.push(`Captured: ${r.capture.messages} messages on ${r.capture.topics} topics${r.capture.observedSeconds != null ? ` over ${r.capture.observedSeconds} s` : ''}`);
  lines.push(`Sparkplug: ${r.summary.nodes} edge node(s), ${r.summary.devices} device(s); ${f.error} error(s), ${f.warn} warning(s), ${f.info} note(s)`);
  for (const n of r.nodes) {
    const state = n.online === true ? 'ONLINE' : n.online === false ? 'OFFLINE' : 'UNKNOWN';
    lines.push('');
    lines.push(`${n.group}/${n.node}: ${state}, bdSeq ${n.bdSeq ?? '?'}, last seq ${n.lastSeq ?? '?'}, ${n.devices.length} device(s)${n.birthSeen ? '' : ', no NBIRTH seen'}`);
    for (const d of n.devices) lines.push(`  device ${d.device}: ${d.online === true ? 'ONLINE' : d.online === false ? 'OFFLINE' : 'UNKNOWN'}, ${d.metricCount} metric(s)${d.birthSeen ? '' : ', no DBIRTH seen'}`);
    if (!n.findings.length) lines.push('  no findings');
    for (const x of n.findings) lines.push(`  [${x.severity.toUpperCase()}] ${x.code}${x.count > 1 ? ` (x${x.count})` : ''}: ${x.text}`);
  }
  if (r.notes.length) { lines.push(''); for (const n of r.notes) lines.push(`Note: ${n}`); }
  lines.push('', '--- full report (JSON) ---', JSON.stringify(r, null, 1));
  return lines.join('\n');
}

// One stored message, decoded as far as it can be, small enough to hand to a model.
function describeMessage(m, sp, { maxBytes = 16384 } = {}) {
  if (!m || m.gone) return null;
  const out = { id: m.id, topic: m.topic, receivedAt: iso(m.ts), size: m.size, qos: m.qos, retain: m.retain, kind: KIND_NAME[m.kind] || 'unknown' };
  const t = parseTopic(m.topic);
  if (t && t.type !== 'STATE') {
    try { out.sparkplug = sp.decode(m.topic, m.payload); } catch (e) { out.decodeError = e.message; }
    return out;
  }
  const body = m.payload.length > maxBytes ? m.payload.subarray(0, maxBytes) : m.payload;
  if (body.length < m.payload.length) out.truncated = true;
  if (m.kind === KIND.BINARY) out.base64 = body.toString('base64');
  else {
    const text = body.toString('utf8');
    if (m.kind === KIND.JSON && !out.truncated) { try { out.json = JSON.parse(text); } catch (e) { out.text = text; } } else out.text = text;
  }
  return out;
}

// MQTT topic filter match ("+" one level, "#" the rest).
function topicMatches(filter, topic) {
  const f = filter.split('/');
  const t = topic.split('/');
  for (let i = 0; i < f.length; i++) {
    if (f[i] === '#') return true;
    if (i >= t.length) return false;
    if (f[i] !== '+' && f[i] !== t[i]) return false;
  }
  return f.length === t.length;
}

module.exports = { buildReport, reportText, nodeRow, metricRows, describeMessage, topicMatches, iso };
