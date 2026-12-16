'use strict';
// Model Context Protocol server on stdio: lets an AI assistant connect to a broker and read
// what Sparkscope sees (nodes, health findings, metrics, messages). JSON-RPC 2.0, one message
// per line. stdout carries protocol messages only; everything else goes to stderr.

const readline = require('readline');
const { version } = require('../package.json');
const { Session } = require('./session');
const { adhocProfile, readProfiles, findProfile, defaultDataDir } = require('./connection');
const { nodeRow, metricRows, describeMessage, topicMatches, iso } = require('./report');

const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const INSTRUCTIONS = 'Sparkscope inspects MQTT brokers and Sparkplug B traffic. Typical flow: connect (saved profile or url), wait a few seconds for traffic, then diagnostic_report for the overall picture or get_findings for the spec violations per edge node. Findings are deterministic checks of the Sparkplug B specification, not guesses. A node with birthSeen false has not sent an NBIRTH since connecting, so its aliases are unresolved until it rebirths.';

const str = (description) => ({ type: 'string', description });
const TOOLS = [
  { name: 'list_profiles', description: 'List the saved broker connection profiles (no secrets).', inputSchema: { type: 'object', properties: {} }, readOnly: true },
  { name: 'connect', description: 'Connect to an MQTT broker and start capturing. Give either a saved profile name or a url. Replaces any existing connection and clears captured data.', inputSchema: { type: 'object', properties: { profile: str('Name or id of a saved profile'), url: str('Broker address, e.g. host:1883, mqtts://host:8883, ws://host:8083/mqtt'), username: str('Username'), password: str('Password'), filter: str('Topic filter to subscribe to (default: the profile\'s filters, or spBv1.0/# for a url)'), insecure: { type: 'boolean', description: 'Skip TLS certificate verification' } } } },
  { name: 'disconnect', description: 'Disconnect from the broker. Captured data stays available.', inputSchema: { type: 'object', properties: {} } },
  { name: 'status', description: 'Connection state, subscriptions and capture counters.', inputSchema: { type: 'object', properties: {} }, readOnly: true },
  { name: 'subscribe', description: 'Subscribe to another topic filter on the current connection.', inputSchema: { type: 'object', properties: { filter: str('MQTT topic filter'), qos: { type: 'integer', enum: [0, 1, 2] } }, required: ['filter'] } },
  { name: 'wait', description: 'Wait while traffic is captured, then return the counters. Use after connect or after a rebirth request.', inputSchema: { type: 'object', properties: { seconds: { type: 'number', description: '1 to 60 (default 5)' } } }, readOnly: true },
  { name: 'list_nodes', description: 'Sparkplug edge nodes and devices seen, with online state and the number of findings.', inputSchema: { type: 'object', properties: {} }, readOnly: true },
  { name: 'get_findings', description: 'Sparkplug B health findings (spec violations and their consequences), for one edge node or all of them.', inputSchema: { type: 'object', properties: { node: str('Edge node as "group/node"; omit for every node') } }, readOnly: true },
  { name: 'get_metrics', description: 'Current merged metric values of an edge node or device (BIRTH plus every DATA since).', inputSchema: { type: 'object', properties: { key: str('"group/node" or "group/node/device"'), filter: str('Only metrics whose name contains this text'), limit: { type: 'integer', description: 'Maximum metrics to return (default 200)' } }, required: ['key'] }, readOnly: true },
  { name: 'list_topics', description: 'Topics seen, with message counts and a preview of the latest payload.', inputSchema: { type: 'object', properties: { filter: str('MQTT topic filter with + and #, or plain text to search for'), limit: { type: 'integer', description: 'Maximum topics to return (default 200)' } } }, readOnly: true },
  { name: 'get_messages', description: 'The most recent messages on one topic, decoded (Sparkplug B, JSON, text or base64).', inputSchema: { type: 'object', properties: { topic: str('Exact topic'), limit: { type: 'integer', description: '1 to 20 (default 1)' } }, required: ['topic'] }, readOnly: true },
  { name: 'diagnostic_report', description: 'Full snapshot: broker, subscriptions, every edge node and device, all findings and notes on how to read them.', inputSchema: { type: 'object', properties: { include_metrics: { type: 'boolean', description: 'Include current metric values (can be large)' } } }, readOnly: true },
];
const WRITE_TOOLS = [
  { name: 'request_rebirth', description: 'Publish an NCMD with Node Control/Rebirth = true to an edge node, so it re-sends its BIRTH messages. This writes to a live system: confirm with the user first.', inputSchema: { type: 'object', properties: { group: str('Sparkplug group id'), node: str('Edge node id') }, required: ['group', 'node'] }, destructive: true },
];

function serve({ allowWrite = false, dataDir, input = process.stdin, output = process.stdout } = {}) {
  const dir = dataDir || defaultDataDir();
  const log = (text) => process.stderr.write(`[sparkscope] ${text}\n`);
  const session = new Session({ log });
  const tools = allowWrite ? [...TOOLS, ...WRITE_TOOLS] : TOOLS;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const counters = () => ({ state: session.conn.state, topics: session.store.topics.size, messages: session.store.total, sparkplugNodes: session.sp.nodes.size });
  const needNode = (key) => {
    const e = session.sp.find(String(key || ''));
    if (!e) throw new Error(`Nothing seen for "${key}". Known edge nodes: ${[...session.sp.nodes.keys()].join(', ') || 'none yet'}`);
    return e;
  };

  const handlers = {
    list_profiles: () => readProfiles(dir).map((p) => ({ name: p.name, id: p.id, url: `${p.protocol}://${p.host}:${p.port}`, username: p.username || null, subscriptions: (p.subscriptions || []).map((s) => s.filter), unreadableSecrets: p.locked })),
    connect: async (a) => {
      let profile;
      if (a.profile) {
        const found = findProfile(readProfiles(dir), a.profile);
        if (!found) throw new Error(`No saved profile named "${a.profile}"`);
        profile = { ...found, tls: { ...found.tls }, subscriptions: [...(found.subscriptions || [])] };
        if (a.username) profile.username = a.username;
        if (a.password) profile.password = a.password;
        else if (profile.locked.includes('password')) throw new Error(`The password of profile "${profile.name}" was encrypted by the desktop app and cannot be read here. Ask the user for it and pass it as password.`);
        if (profile.locked.includes('client key')) throw new Error(`The client key of profile "${profile.name}" was encrypted by the desktop app and cannot be read here.`);
        if (a.insecure) profile.tls.rejectUnauthorized = false;
        if (a.filter) profile.subscriptions = [{ filter: a.filter, qos: 0 }];
      } else if (a.url) {
        profile = adhocProfile({ url: a.url, username: a.username, password: a.password, rejectUnauthorized: !a.insecure, filter: a.filter || 'spBv1.0/#' });
        profile.reconnect = true;
      } else throw new Error('Give either profile or url');
      const r = await session.connect(profile);
      return { connected: true, url: r.url, clientId: r.clientId, subscriptions: session.subs };
    },
    disconnect: () => { session.disconnect(); return counters(); },
    status: () => ({ broker: { ...session.conn, since: iso(session.conn.since) }, subscriptions: session.subs, ...counters(), writesAllowed: allowWrite }),
    subscribe: async (a) => { await session.subscribe(String(a.filter), [0, 1, 2].includes(a.qos) ? a.qos : 0); return { subscriptions: session.subs }; },
    wait: async (a) => { const s = Math.min(60, Math.max(1, Number(a.seconds) || 5)); await sleep(s * 1000); return { waitedSeconds: s, ...counters() }; },
    list_nodes: () => ({
      nodes: [...session.sp.nodes.values()].map((n) => ({
        key: n.key, group: n.group, node: n.node, online: n.online, birthSeen: n.birthSeen, metricCount: n.metrics.size, lastMessageAt: iso(n.lastAt),
        findings: { error: 0, warn: 0, info: 0, ...[...n.issues.values()].reduce((acc, i) => { acc[i.level] = (acc[i.level] || 0) + 1; return acc; }, {}) },
        devices: [...n.devices.values()].map((d) => ({ key: d.key, device: d.device, online: d.online, birthSeen: d.birthSeen, metricCount: d.metrics.size, lastMessageAt: iso(d.lastAt) })),
      })),
      hostApplications: [...session.sp.hosts.values()].map((h) => ({ host: h.host, online: h.online, lastSeenAt: iso(h.lastAt) })),
    }),
    get_findings: (a) => {
      session.sp.checkRebirths(Date.now());
      const nodes = a.node ? [needNode(a.node)] : [...session.sp.nodes.values()];
      if (a.node && nodes[0].kind !== 'node') throw new Error('Findings are recorded per edge node: pass "group/node"');
      return { nodes: nodes.map((n) => { const r = nodeRow(n); return { key: n.key, online: r.online, birthSeen: r.birthSeen, bdSeq: r.bdSeq, lastSeq: r.lastSeq, sequenceGaps: r.sequenceGaps, findings: r.findings }; }) };
    },
    get_metrics: (a) => {
      const e = needNode(a.key);
      const r = metricRows(e, { filter: a.filter, limit: Math.min(2000, Math.max(1, Number(a.limit) || 200)) });
      return { key: e.key, online: e.online, birthSeen: e.birthSeen, total: r.total, returned: r.metrics.length, metrics: r.metrics };
    },
    list_topics: (a) => {
      const limit = Math.min(2000, Math.max(1, Number(a.limit) || 200));
      const f = String(a.filter || '');
      const wild = /[+#]/.test(f);
      const rows = [];
      let total = 0;
      for (const t of session.store.topics.values()) {
        if (f && !(wild ? topicMatches(f, t.topic) : t.topic.toLowerCase().includes(f.toLowerCase()))) continue;
        total++;
        if (rows.length >= limit) continue;
        const m = t.history[t.history.length - 1];
        rows.push({ topic: t.topic, messages: t.count, lastAt: m ? iso(m.ts) : null, size: m ? m.size : null, preview: m ? m.preview : null });
      }
      return { total, returned: rows.length, topics: rows };
    },
    get_messages: (a) => {
      const t = session.store.topics.get(String(a.topic));
      if (!t) throw new Error(`No messages captured on "${a.topic}"`);
      const limit = Math.min(20, Math.max(1, Number(a.limit) || 1));
      return { topic: t.topic, messagesSeen: t.count, messages: t.history.slice(-limit).map((m) => describeMessage(m, session.sp)).filter(Boolean) };
    },
    diagnostic_report: (a) => { session.sp.checkRebirths(Date.now()); return session.report({ metrics: !!a.include_metrics }); },
    request_rebirth: async (a) => {
      if (!a.group || !a.node) throw new Error('group and node are required');
      const topic = await session.requestRebirth(String(a.group), String(a.node));
      return { published: topic, next: 'Wait a few seconds, then check get_findings: a node that does not answer within 10 s is flagged rebirth-ignored.' };
    },
  };

  const write = (msg) => output.write(`${JSON.stringify(msg)}\n`);
  const reply = (id, result) => write({ jsonrpc: '2.0', id, result });
  const fail = (id, code, message) => write({ jsonrpc: '2.0', id, error: { code, message } });

  async function onMessage(msg) {
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') { if (msg && msg.id !== undefined && !('result' in msg) && !('error' in msg)) fail(msg.id, -32600, 'Invalid request'); return; }
    const { id, method, params = {} } = msg;
    const isRequest = id !== undefined && id !== null;
    switch (method) {
      case 'initialize':
        return reply(id, { protocolVersion: PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOLS[0], capabilities: { tools: {} }, serverInfo: { name: 'sparkscope', title: 'Sparkscope', version }, instructions: INSTRUCTIONS });
      case 'ping': return reply(id, {});
      case 'tools/list':
        return reply(id, { tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: { readOnlyHint: !!t.readOnly, destructiveHint: !!t.destructive, openWorldHint: true } })) });
      case 'tools/call': {
        const fn = tools.some((t) => t.name === params.name) && handlers[params.name];
        if (!fn) return fail(id, -32602, `Unknown tool: ${params.name}`);
        try {
          const result = await fn(params.arguments || {});
          return reply(id, { content: [{ type: 'text', text: JSON.stringify(result) }] });
        } catch (e) {
          return reply(id, { content: [{ type: 'text', text: e.message }], isError: true });
        }
      }
      default:
        if (isRequest) fail(id, -32601, `Method not found: ${method}`);
        return undefined; // notifications (initialized, cancelled, …) need no answer
    }
  }

  return new Promise((resolve) => {
    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      let msg;
      try { msg = JSON.parse(line); } catch (e) { fail(null, -32700, 'Parse error'); return; }
      for (const m of Array.isArray(msg) ? msg : [msg]) onMessage(m).catch((e) => log(`Unhandled: ${e.stack || e.message}`));
    });
    rl.on('close', () => { session.close(); resolve(); });
    log(`MCP server ready (${tools.length} tools${allowWrite ? ', writes allowed' : ', read-only'})`);
  });
}

module.exports = { serve, TOOLS, WRITE_TOOLS };
