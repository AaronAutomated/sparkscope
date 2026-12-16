'use strict';
// Sparkscope server: holds the MQTT connection and message store, serves the UI and
// streams updates to browsers over a WebSocket.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mqtt = require('mqtt');
const { WebSocketServer } = require('ws');
const { Store } = require('./store');
const { SparkplugState, encodeRebirth, encodePayload, parseTopic } = require('./sparkplug');

// Overridden by start() when the desktop app embeds this server.
const cfg = {
  port: Number(process.env.PORT || 8590),
  host: process.env.HOST || '0.0.0.0',
  dataDir: process.env.DATA_DIR || path.join(__dirname, '..', 'data'),
  token: null, // when set, the WebSocket only accepts clients that present it
  encrypt: null, // optional (text) => text pair for secrets at rest
  decrypt: null,
};
const PUBLIC = path.join(__dirname, '..', 'public');
const TICK_MS = 200;
const MAX_PAYLOAD_SEND = 4 * 1024 * 1024;

const sp = new SparkplugState();
const store = new Store(sp, { budgetBytes: Number(process.env.STORE_MB || 256) * 1024 * 1024 });

// ---------- profiles ----------
const profileFile = () => path.join(cfg.dataDir, 'profiles.json');
const SECRET = 'enc:';
const seal = (v) => (v && cfg.encrypt ? SECRET + cfg.encrypt(v) : v);
function unseal(v) {
  if (typeof v !== 'string' || !v.startsWith(SECRET)) return v;
  try { return cfg.decrypt ? cfg.decrypt(v.slice(SECRET.length)) : ''; } catch (e) { return ''; }
}
let profiles = [];
function loadProfiles() {
  try {
    profiles = JSON.parse(fs.readFileSync(profileFile(), 'utf8'));
    for (const p of profiles) {
      p.password = unseal(p.password);
      if (p.tls) { p.tls.key = unseal(p.tls.key); p.tls.passphrase = unseal(p.tls.passphrase); }
    }
  } catch (e) {
    profiles = [{
      id: crypto.randomUUID(), name: 'local broker', protocol: 'mqtt', host: '127.0.0.1', port: 1883, path: '',
      clientId: '', username: '', password: '', keepalive: 60, clean: true, version: 4, reconnect: true,
      tls: { rejectUnauthorized: true, ca: '', cert: '', key: '', servername: '' },
      subscriptions: [{ filter: '#', qos: 0 }],
    }];
  }
}
function saveProfiles() {
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const out = profiles.map((p) => ({ ...p, password: seal(p.password), tls: { ...p.tls, key: seal(p.tls && p.tls.key), passphrase: seal(p.tls && p.tls.passphrase) } }));
  fs.writeFileSync(profileFile(), JSON.stringify(out, null, 2), { mode: 0o600 });
}
// Secrets never go back to the browser; it only learns whether one is set.
function publicProfile(p) {
  const tls = p.tls || {};
  return { ...p, password: '', hasPassword: !!p.password, tls: { ...tls, key: '', hasKey: !!tls.key, passphrase: '', hasPassphrase: !!tls.passphrase } };
}
function upsertProfile(input) {
  const prev = profiles.find((p) => p.id === input.id);
  const tls = input.tls || {};
  const p = {
    id: prev ? prev.id : crypto.randomUUID(),
    name: String(input.name || 'unnamed').slice(0, 100),
    protocol: ['mqtt', 'mqtts', 'ws', 'wss'].includes(input.protocol) ? input.protocol : 'mqtt',
    host: String(input.host || '').trim(),
    port: Number(input.port) || 1883,
    path: String(input.path || ''),
    clientId: String(input.clientId || ''),
    username: String(input.username || ''),
    password: input.password ? String(input.password) : input.clearPassword ? '' : prev ? prev.password : '',
    keepalive: Number.isFinite(Number(input.keepalive)) ? Number(input.keepalive) : 60,
    clean: input.clean !== false,
    version: Number(input.version) === 5 ? 5 : Number(input.version) === 3 ? 3 : 4,
    reconnect: input.reconnect !== false,
    tls: {
      rejectUnauthorized: tls.rejectUnauthorized !== false,
      ca: String(tls.ca || ''),
      cert: String(tls.cert || ''),
      key: tls.key ? String(tls.key) : tls.clearKey ? '' : prev && prev.tls ? prev.tls.key : '',
      passphrase: tls.passphrase ? String(tls.passphrase) : tls.key || tls.clearKey ? '' : prev && prev.tls ? prev.tls.passphrase || '' : '',
      servername: String(tls.servername || ''),
    },
    subscriptions: (Array.isArray(input.subscriptions) ? input.subscriptions : [])
      .filter((s) => s && s.filter).map((s) => ({ filter: String(s.filter), qos: [0, 1, 2].includes(s.qos) ? s.qos : 0 })),
  };
  if (prev) profiles[profiles.indexOf(prev)] = p; else profiles.push(p);
  saveProfiles();
  return p;
}

// ---------- connection ----------
let client = null;
let generation = 0;
const conn = { state: 'disconnected', profileId: null, name: null, url: null, error: null, since: null, clientId: null };
let subs = []; // { filter, qos, state: 'pending' | 'active' | 'failed', error }
const logs = [];
const clients = new Set();

function log(level, text) {
  const entry = { ts: Date.now(), level, text };
  logs.push(entry);
  if (logs.length > 2000) logs.shift();
  broadcast({ t: 'log', entry });
  if (level === 'error') console.error(text); else console.log(text);
}
function setConn(patch) {
  Object.assign(conn, patch);
  broadcast({ t: 'conn', conn });
}
function sendSubs() { broadcast({ t: 'subs', subs }); }

function doSubscribe(filter, qos) {
  let s = subs.find((x) => x.filter === filter);
  if (!s) { s = { filter, qos, state: 'pending', error: null }; subs.push(s); }
  s.qos = qos; s.state = 'pending'; s.error = null;
  sendSubs();
  if (!client || !client.connected) return;
  client.subscribe(filter, { qos }, (err, granted) => {
    const g = granted && granted[0];
    if (err || (g && g.qos >= 128)) {
      s.state = 'failed';
      s.error = err ? err.message : `broker refused (reason ${g.qos})`;
      log('error', `Subscribe ${filter} failed: ${s.error}`);
    } else {
      s.state = 'active';
      log('info', `Subscribed ${filter} (QoS ${g ? g.qos : qos})`);
    }
    sendSubs();
  });
}

// ---------- saved messages (the "clipboard" of predefined messages) ----------
const snippetFile = () => path.join(cfg.dataDir, 'messages.json');
let snippets = [];
function loadSnippets() {
  try { snippets = JSON.parse(fs.readFileSync(snippetFile(), 'utf8')); } catch (e) { snippets = []; }
}
function saveSnippets() {
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  fs.writeFileSync(snippetFile(), JSON.stringify(snippets, null, 2), { mode: 0o600 });
}

// Turn what the user typed into the bytes to publish.
function buildPayload(m) {
  if (m.encoding === 'hex') {
    const hex = String(m.payload || '').replace(/[\s,]|0x/g, '');
    if (!/^([0-9a-fA-F]{2})*$/.test(hex)) throw new Error('payload is not valid hex');
    return Buffer.from(hex, 'hex');
  }
  if (m.encoding === 'base64') return Buffer.from(String(m.payload || ''), 'base64');
  if (m.encoding === 'sparkplug') {
    let doc;
    try { doc = JSON.parse(String(m.payload || '')); } catch (e) { throw new Error(`Sparkplug payload is not valid JSON: ${e.message}`); }
    return encodePayload(doc, { autoTimestamp: m.autoTs !== false });
  }
  return Buffer.from(String(m.payload ?? ''), 'utf8');
}

// "mqtts://host:8883", "host:1883", "ws://host:8083/mqtt" -> a throwaway profile that is never saved.
function adhocProfile(m) {
  let text = String(m.url || '').trim();
  if (!text) throw new Error('Enter a broker address');
  if (!/^[a-z]+:\/\//i.test(text)) text = `mqtt://${text}`;
  let u;
  try { u = new URL(text); } catch (e) { throw new Error(`"${m.url}" is not a broker address (try host:1883 or mqtts://host:8883)`); }
  const protocol = u.protocol.replace(':', '').toLowerCase().replace(/^tcp$/, 'mqtt').replace(/^ssl$|^tls$/, 'mqtts');
  if (!['mqtt', 'mqtts', 'ws', 'wss'].includes(protocol)) throw new Error(`Unsupported scheme "${u.protocol}//" — use mqtt, mqtts, ws or wss`);
  return {
    id: null, name: `${u.hostname} (ad-hoc)`, protocol, host: u.hostname.replace(/^\[|\]$/g, ''),
    port: Number(u.port) || { mqtt: 1883, mqtts: 8883, ws: 8083, wss: 8084 }[protocol],
    path: u.pathname && u.pathname !== '/' ? u.pathname : '', clientId: '',
    username: String(m.username || decodeURIComponent(u.username || '')), password: String(m.password || decodeURIComponent(u.password || '')),
    keepalive: 60, clean: true, version: Number(m.version) === 5 ? 5 : 4, reconnect: false,
    tls: { rejectUnauthorized: m.rejectUnauthorized !== false, ca: '', cert: '', key: '', servername: '' },
    subscriptions: [{ filter: String(m.filter || '#'), qos: 0 }],
  };
}

function connect(profileId) {
  const p = profiles.find((x) => x.id === profileId);
  if (!p) return log('error', 'Unknown connection profile');
  return connectProfile(p);
}

function connectProfile(p) {
  if (!p.host) return log('error', `Profile "${p.name}" has no broker address`);
  disconnect(true);
  const gen = ++generation;
  recent.length = 0; dirtyTopics.clear(); streamBuf = [];
  store.clear();
  broadcast({ t: 'cleared' });

  const secure = p.protocol === 'mqtts' || p.protocol === 'wss';
  const ws = p.protocol === 'ws' || p.protocol === 'wss';
  const clientId = p.clientId || `sparkscope-${crypto.randomBytes(4).toString('hex')}`;
  const url = `${p.protocol}://${p.host}:${p.port}${ws ? (p.path || '/mqtt') : ''}`;
  const opts = {
    protocol: p.protocol, host: p.host, port: p.port, clientId,
    keepalive: p.keepalive, clean: p.clean, protocolVersion: p.version,
    reconnectPeriod: p.reconnect ? 4000 : 0, connectTimeout: 15000, resubscribe: false,
  };
  if (p.version === 3) opts.protocolId = 'MQIsdp';
  if (ws) opts.path = p.path || '/mqtt';
  if (p.username) opts.username = p.username;
  if (p.password) opts.password = p.password;
  if (secure) {
    const tls = p.tls || {};
    opts.rejectUnauthorized = tls.rejectUnauthorized !== false;
    if (tls.ca) opts.ca = tls.ca;
    if (tls.cert) opts.cert = tls.cert;
    if (tls.key) opts.key = tls.key;
    if (tls.passphrase) opts.passphrase = tls.passphrase;
    if (tls.servername) opts.servername = tls.servername;
  }

  subs = (p.subscriptions || []).map((s) => ({ filter: s.filter, qos: s.qos, state: 'pending', error: null }));
  sendSubs();
  setConn({ state: 'connecting', profileId: p.id, name: p.name, url, error: null, since: Date.now(), clientId });
  log('info', `Connecting to ${url} as ${clientId} (MQTT ${p.version === 5 ? '5' : p.version === 3 ? '3.1' : '3.1.1'})`);

  let c;
  try {
    c = mqtt.connect(opts);
  } catch (e) {
    setConn({ state: 'disconnected', error: e.message });
    return log('error', `Connect failed: ${e.message}`);
  }
  client = c;
  const mine = () => gen === generation;
  c.on('connect', (ack) => {
    if (!mine()) return;
    setConn({ state: 'connected', error: null, since: Date.now() });
    log('info', `Connected to ${url}${ack && ack.sessionPresent ? ' (session present)' : ''}`);
    for (const s of subs) doSubscribe(s.filter, s.qos);
  });
  c.on('reconnect', () => { if (mine()) { setConn({ state: 'connecting' }); log('info', 'Reconnecting…'); } });
  c.on('close', () => {
    if (!mine()) return;
    const wasConnected = conn.state === 'connected';
    setConn({ state: p.reconnect ? 'connecting' : 'disconnected' });
    if (wasConnected) log('warn', 'Connection closed');
    if (!p.reconnect) { c.end(true); if (client === c) client = null; }
  });
  c.on('offline', () => { if (mine()) log('warn', 'Client offline'); });
  c.on('error', (err) => {
    if (!mine()) return;
    setConn({ error: err.message });
    log('error', `Connection error: ${err.message}`);
  });
  c.on('disconnect', (packet) => { if (mine()) log('warn', `Broker sent DISCONNECT (reason ${packet && packet.reasonCode})`); });
  c.on('message', (topic, payload, packet) => { if (mine()) onMessage(topic, payload, packet); });
}

function disconnect(quiet) {
  generation++;
  if (client) {
    try { client.end(true); } catch (e) { /* already closed */ }
    client = null;
    if (!quiet) log('info', 'Disconnected');
  }
  for (const s of subs) s.state = 'pending';
  setConn({ state: 'disconnected', error: null, since: Date.now() });
}

// ---------- message flow ----------
const dirtyTopics = new Set();
let streamBuf = [];
let streamDropped = 0;
const recent = []; // ring of recent message rows for browsers that connect later
let rateCount = 0;
let rate = 0;
let rateBytes = 0;
let byteRate = 0;

const topicRow = (t) => {
  const m = t.history[t.history.length - 1];
  return [t.topic, t.count, m.ts, m.size, m.retain ? 1 : 0, m.kind, m.preview];
};
const streamRow = (m) => [m.id, m.topic, m.ts, m.size, m.qos, m.retain ? 1 : 0, m.kind, m.preview];
const histRow = (m) => [m.id, m.ts, m.size, m.qos, m.retain ? 1 : 0, m.preview];

function onMessage(topic, payload, packet) {
  const { msg, t } = store.add(topic, payload, packet);
  rateCount++;
  rateBytes += msg.size;
  dirtyTopics.add(t);
  if (streamBuf.length < 400) streamBuf.push(msg); else streamDropped++;
  recent.push(msg);
  if (recent.length > 3000) recent.splice(0, 1000);
}

function fullMessage(m, forceSparkplug) {
  if (!m || m.gone) return null;
  const out = {
    id: m.id, topic: m.topic, ts: m.ts, size: m.size, qos: m.qos, retain: m.retain, dup: m.dup, kind: m.kind,
  };
  if (m.props) {
    const props = { ...m.props };
    if (Buffer.isBuffer(props.correlationData)) props.correlationData = props.correlationData.toString('hex');
    out.props = props;
  }
  const body = m.payload.length > MAX_PAYLOAD_SEND ? m.payload.subarray(0, MAX_PAYLOAD_SEND) : m.payload;
  if (body.length < m.payload.length) out.truncated = true;
  out.b64 = body.toString('base64');
  const spTopic = parseTopic(m.topic);
  if ((spTopic && spTopic.type !== 'STATE') || forceSparkplug) {
    try {
      out.sparkplug = sp.decode(m.topic, m.payload);
      if (spTopic) out.spTopic = spTopic;
    } catch (e) {
      out.spError = e.message;
    }
  }
  return out;
}

function send(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}
function broadcast(obj) {
  if (!clients.size) return;
  const s = JSON.stringify(obj);
  for (const ws of clients) if (ws.readyState === 1) ws.send(s);
}
function stats() {
  return { topics: store.topics.size, total: store.total, bytes: store.bytes, rate, byteRate };
}

let lastRateAt = Date.now();
setInterval(() => {
  const now = Date.now();
  if (now - lastRateAt >= 1000) {
    const dt = (now - lastRateAt) / 1000;
    rate = Math.round((rateCount / dt) * 10) / 10;
    byteRate = Math.round(rateBytes / dt);
    rateCount = 0; rateBytes = 0; lastRateAt = now;
    broadcast({ t: 'stats', stats: stats() });
  }
  if (!clients.size) {
    dirtyTopics.clear(); streamBuf = []; streamDropped = 0;
    return;
  }
  sp.checkRebirths(now);
  const spTree = sp.treeDirty ? sp.tree() : null;
  sp.treeDirty = false;
  if (dirtyTopics.size || streamBuf.length || spTree) {
    const batch = { t: 'batch' };
    if (dirtyTopics.size) batch.topics = [...dirtyTopics].filter((t) => t.history.length).map(topicRow);
    if (streamBuf.length) batch.stream = streamBuf.map(streamRow);
    if (streamDropped) batch.dropped = streamDropped;
    if (spTree) batch.sp = spTree;
    const s = JSON.stringify(batch);
    for (const ws of clients) {
      // A browser that cannot keep up gets a fresh snapshot later instead of an ever-growing queue.
      if (ws.bufferedAmount > 8 * 1024 * 1024) { ws.lagging = true; continue; }
      if (ws.lagging) { ws.lagging = false; sendSnapshot(ws); continue; }
      if (ws.readyState === 1) ws.send(s);
    }
    for (const ws of clients) {
      if (ws.watch && ws.readyState === 1 && !ws.lagging) {
        const t = store.topics.get(ws.watch);
        if (t && dirtyTopics.has(t)) {
          const fresh = t.history.filter((m) => m.id > ws.watchSeen);
          if (fresh.length) {
            ws.watchSeen = fresh[fresh.length - 1].id;
            send(ws, { t: 'detailUpdate', topic: t.topic, count: t.count, metas: fresh.map(histRow), msg: ws.live ? fullMessage(fresh[fresh.length - 1], ws.forceSp) : null });
          }
        }
      }
    }
    dirtyTopics.clear(); streamBuf = []; streamDropped = 0;
  }
  // Sparkplug entity deltas for whoever is watching one.
  for (const key of sp.watched) {
    const e = sp.find(key);
    if (!e || (!e.reset && !e.changed.size)) continue;
    const msg = e.reset
      ? { t: 'spEntity', key, full: true, info: sp.info(e), metrics: [...e.metrics.values()] }
      : { t: 'spEntity', key, full: false, info: sp.info(e), metrics: [...e.changed].map((k) => e.metrics.get(k)).filter(Boolean) };
    e.reset = false;
    e.changed.clear();
    for (const ws of clients) if (ws.spWatch === key) send(ws, msg);
  }
}, TICK_MS);

function sendSnapshot(ws) {
  send(ws, { t: 'cleared' });
  const rows = [];
  for (const t of store.topics.values()) if (t.history.length) rows.push(topicRow(t));
  for (let i = 0; i < rows.length; i += 5000) send(ws, { t: 'batch', topics: rows.slice(i, i + 5000) });
  send(ws, { t: 'batch', stream: recent.filter((m) => !m.gone).slice(-2000).map(streamRow), sp: sp.tree() });
}

function refreshSpWatched() {
  const keys = new Set();
  for (const ws of clients) if (ws.spWatch) keys.add(ws.spWatch);
  sp.watched = keys;
}

function handle(ws, m) {
  switch (m.t) {
    case 'saveProfile': {
      const p = upsertProfile(m.profile || {});
      broadcast({ t: 'profiles', profiles: profiles.map(publicProfile) });
      send(ws, { t: 'profileSaved', id: p.id });
      break;
    }
    case 'deleteProfile':
      profiles = profiles.filter((p) => p.id !== m.id);
      saveProfiles();
      broadcast({ t: 'profiles', profiles: profiles.map(publicProfile) });
      break;
    case 'connect': connect(m.id); break;
    case 'disconnect': disconnect(false); break;
    case 'subscribe':
      if (typeof m.filter === 'string' && m.filter) doSubscribe(m.filter, [0, 1, 2].includes(m.qos) ? m.qos : 0);
      break;
    case 'unsubscribe': {
      subs = subs.filter((s) => s.filter !== m.filter);
      sendSubs();
      if (client && client.connected) client.unsubscribe(m.filter, () => log('info', `Unsubscribed ${m.filter}`));
      break;
    }
    case 'clear':
      store.clear(); recent.length = 0; dirtyTopics.clear(); streamBuf = [];
      broadcast({ t: 'cleared' });
      log('info', 'Cleared all captured messages');
      break;
    case 'watch': {
      ws.watch = m.topic || null;
      ws.live = m.live !== false;
      ws.forceSp = !!m.forceSp;
      const t = ws.watch && store.topics.get(ws.watch);
      if (!t) { ws.watchSeen = 0; break; }
      const last = t.history[t.history.length - 1];
      ws.watchSeen = last ? last.id : 0;
      send(ws, { t: 'detail', topic: t.topic, count: t.count, history: t.history.map(histRow), msg: fullMessage(last, ws.forceSp) });
      break;
    }
    case 'live':
      ws.live = !!m.live;
      if ('forceSp' in m) ws.forceSp = !!m.forceSp;
      break;
    case 'getMsg':
      send(ws, { t: 'msg', req: m.req, topic: m.topic, msg: fullMessage(store.find(m.topic, m.id), !!m.forceSp) });
      break;
    case 'publish': {
      if (!client || !client.connected) { send(ws, { t: 'toast', level: 'error', text: 'Not connected' }); break; }
      let payload;
      try { payload = buildPayload(m); } catch (e) { send(ws, { t: 'toast', level: 'error', text: e.message }); break; }
      client.publish(String(m.topic), payload, { qos: [0, 1, 2].includes(m.qos) ? m.qos : 0, retain: !!m.retain }, (err) => {
        if (err) { log('error', `Publish to ${m.topic} failed: ${err.message}`); send(ws, { t: 'toast', level: 'error', text: `Publish failed: ${err.message}` }); }
        else { log('info', `Published ${payload.length} bytes to ${m.topic} (QoS ${m.qos || 0}${m.retain ? ', retained' : ''})`); send(ws, { t: 'published', req: m.req }); }
      });
      break;
    }
    case 'spCheck': {
      // Dry run for the payload editor: does this JSON encode, and how big is it?
      try { send(ws, { t: 'spChecked', req: m.req, ok: true, size: buildPayload({ encoding: 'sparkplug', payload: m.payload, autoTs: m.autoTs }).length }); }
      catch (e) { send(ws, { t: 'spChecked', req: m.req, ok: false, error: e.message }); }
      break;
    }
    case 'connectAdhoc':
      try { connectProfile(adhocProfile(m)); } catch (e) { send(ws, { t: 'toast', level: 'error', text: e.message }); }
      break;
    case 'saveSnippet': {
      const s = m.snippet || {};
      const prev = snippets.find((x) => x.id === s.id);
      const item = {
        id: prev ? prev.id : crypto.randomUUID(), name: String(s.name || 'unnamed').slice(0, 120), topic: String(s.topic || ''),
        payload: String(s.payload ?? ''), encoding: ['text', 'hex', 'base64', 'sparkplug'].includes(s.encoding) ? s.encoding : 'text',
        qos: [0, 1, 2].includes(s.qos) ? s.qos : 0, retain: !!s.retain, autoTs: s.autoTs !== false,
      };
      if (prev) snippets[snippets.indexOf(prev)] = item; else snippets.push(item);
      saveSnippets();
      broadcast({ t: 'snippets', snippets });
      send(ws, { t: 'snippetSaved', id: item.id });
      break;
    }
    case 'deleteSnippet':
      snippets = snippets.filter((x) => x.id !== m.id);
      saveSnippets();
      broadcast({ t: 'snippets', snippets });
      break;
    case 'spWatch': {
      ws.spWatch = m.key || null;
      refreshSpWatched();
      const e = ws.spWatch && sp.find(ws.spWatch);
      if (e) send(ws, { t: 'spEntity', key: e.key, full: true, info: sp.info(e), metrics: [...e.metrics.values()] });
      break;
    }
    case 'spRebirth': {
      if (!client || !client.connected) { send(ws, { t: 'toast', level: 'error', text: 'Not connected' }); break; }
      const topic = `spBv1.0/${m.group}/NCMD/${m.node}`;
      sp.rebirthRequested(m.group, m.node, Date.now());
      client.publish(topic, encodeRebirth(), { qos: 0, retain: false }, (err) => {
        if (err) log('error', `Rebirth request failed: ${err.message}`);
        else { log('info', `Sent rebirth request to ${topic}`); send(ws, { t: 'toast', level: 'info', text: `Rebirth requested from ${m.group}/${m.node}` }); }
      });
      break;
    }
    default: break;
  }
}

// ---------- http + ws ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };
const server = http.createServer((req, res) => {
  let rel = decodeURIComponent((req.url || '/').split('?')[0]);
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
});

const wss = new WebSocketServer({
  server, path: '/ws', maxPayload: 32 * 1024 * 1024,
  verifyClient: ({ req }) => !cfg.token || new URL(req.url, 'http://x').searchParams.get('k') === cfg.token,
});
wss.on('connection', (ws) => {
  clients.add(ws);
  ws.watch = null; ws.watchSeen = 0; ws.live = true; ws.spWatch = null;
  send(ws, { t: 'init', profiles: profiles.map(publicProfile), conn, subs, snippets, stats: stats(), logs: logs.slice(-500) });
  sendSnapshot(ws);
  ws.on('message', (data) => {
    let m;
    try { m = JSON.parse(data.toString()); } catch (e) { return; }
    try { handle(ws, m); } catch (e) { log('error', `Request ${m && m.t} failed: ${e.message}`); }
  });
  ws.on('close', () => { clients.delete(ws); refreshSpWatched(); });
  ws.on('error', () => {});
});

function start(options = {}) {
  Object.assign(cfg, options);
  loadProfiles();
  loadSnippets();
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(cfg.port, cfg.host, () => resolve(server.address().port));
  });
}
function stop() { disconnect(true); server.close(); }

if (require.main === module) {
  start().then((port) => console.log(`Sparkscope listening on http://${cfg.host}:${port}`));
  process.on('SIGTERM', () => { disconnect(true); process.exit(0); });
  process.on('SIGINT', () => { disconnect(true); process.exit(0); });
}

// Used by the desktop app's "demo broker" menu item: make sure a profile exists, then connect to it.
function connectTo({ name, host, port }) {
  let p = profiles.find((x) => x.host === host && x.port === port && x.protocol === 'mqtt');
  if (!p) {
    p = upsertProfile({ name, protocol: 'mqtt', host, port, subscriptions: [{ filter: '#', qos: 0 }] });
    broadcast({ t: 'profiles', profiles: profiles.map(publicProfile) });
  }
  connect(p.id);
}

module.exports = { start, stop, connectTo };
