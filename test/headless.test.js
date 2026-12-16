'use strict';
// End-to-end: a real broker, a misbehaving edge node, then the same findings through the
// Session report, the `check` command and the MCP server.
const test = require('node:test');
const assert = require('node:assert');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const mqtt = require('mqtt');
const aedes = require('aedes');
const { Payload } = require('../server/sparkplug');
const { Session } = require('../server/session');
const { adhocProfile } = require('../server/connection');
const { reportText, topicMatches } = require('../server/report');

const enc = (o) => Buffer.from(Payload.encode(Payload.create(o)).finish());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CLI = path.join(__dirname, '..', 'server', 'cli.js');

// A node whose NBIRTH is wrong in three ways, then a sequence gap, then a death nobody will honour.
function faultyTraffic(c) {
  c.publish('spBv1.0/Plant/NBIRTH/Edge1', enc({ timestamp: Date.now(), seq: 4, metrics: [{ name: 'Pressure', alias: 1, datatype: 9, float_value: 12.5 }] }));
  c.publish('spBv1.0/Plant/DBIRTH/Edge1/Pump', enc({ timestamp: Date.now(), seq: 5, metrics: [{ name: 'Speed', alias: 2, datatype: 3, int_value: 1200 }] }));
  c.publish('spBv1.0/Plant/DDATA/Edge1/Pump', enc({ timestamp: Date.now(), seq: 9, metrics: [{ alias: 2, datatype: 3, int_value: 1250 }] }));
  c.publish('spBv1.0/Plant/NDEATH/Edge1', enc({ metrics: [{ name: 'bdSeq', datatype: 8, long_value: 3, is_historical: true }] }));
  c.publish('site/a/temp', '21.5');
}

let broker; let srv; let port; let pub; let ticker;
test.before(async () => {
  broker = aedes();
  srv = net.createServer(broker.handle);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  port = srv.address().port;
  pub = mqtt.connect({ host: '127.0.0.1', port });
  await new Promise((r) => pub.once('connect', r));
  ticker = setInterval(() => faultyTraffic(pub), 400);
});
test.after(async () => {
  clearInterval(ticker);
  pub.end(true);
  await new Promise((r) => broker.close(r));
  await new Promise((r) => srv.close(r));
});

const EXPECTED = ['nbirth-bdseq', 'nbirth-rebirth', 'nbirth-seq', 'ndeath-historical', 'seq'];

test('session report lists the findings against the node', async () => {
  const s = new Session();
  await s.connect(adhocProfile({ url: `127.0.0.1:${port}`, filter: '#' }));
  await sleep(1300);
  const r = s.report({ metrics: true });
  s.close();
  assert.strictEqual(r.broker.state, 'connected');
  assert.strictEqual(r.summary.nodes, 1);
  assert.strictEqual(r.summary.devices, 1);
  assert.strictEqual(r.summary.healthy, false);
  const node = r.nodes[0];
  assert.strictEqual(`${node.group}/${node.node}`, 'Plant/Edge1');
  for (const code of EXPECTED) assert.ok(node.findings.some((f) => f.code === code), `missing ${code}`);
  assert.ok(node.findings[0].severity === 'error', 'errors sort first');
  assert.strictEqual(node.devices[0].metrics[0].name, 'Speed');
  assert.ok(r.capture.topics >= 5);
  const text = reportText(r);
  assert.match(text, /Plant\/Edge1/);
  assert.match(text, /\[ERROR\] ndeath-historical/);
  assert.doesNotThrow(() => JSON.parse(text.split('--- full report (JSON) ---\n')[1]));
});

test('connect rejects when the broker is not there', async () => {
  const s = new Session();
  await assert.rejects(s.connect(adhocProfile({ url: '127.0.0.1:1' }), { timeoutMs: 3000 }));
  assert.strictEqual(s.conn.state, 'disconnected');
  s.close();
});

test('topic filters match like MQTT', () => {
  assert.ok(topicMatches('spBv1.0/#', 'spBv1.0/G/NDATA/N'));
  assert.ok(topicMatches('a/+/c', 'a/b/c'));
  assert.ok(!topicMatches('a/+/c', 'a/b/c/d'));
  assert.ok(!topicMatches('a/b', 'a'));
  assert.ok(topicMatches('#', 'anything/at/all'));
});

function run(args, env = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, ...env } });
    let out = ''; let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

test('check prints the report as JSON and exits 1 on errors', async () => {
  const r = await run(['check', '--url', `127.0.0.1:${port}`, '--seconds', '2']);
  assert.strictEqual(r.code, 1, r.err);
  const report = JSON.parse(r.out);
  assert.strictEqual(report.tool, 'sparkscope');
  for (const code of EXPECTED) assert.ok(report.nodes[0].findings.some((f) => f.code === code), `missing ${code}`);
  assert.strictEqual(report.nodes[0].metrics, undefined, 'values only with --metrics');
});

test('check exit codes: never fails with --fail-on never, 2 when it cannot run', async () => {
  assert.strictEqual((await run(['check', '--url', `127.0.0.1:${port}`, '--seconds', '1', '--fail-on', 'never'])).code, 0);
  const bad = await run(['check', '--url', '127.0.0.1:1', '--seconds', '1']);
  assert.strictEqual(bad.code, 2);
  assert.strictEqual(bad.out, '', 'nothing on stdout when it could not run');
  assert.strictEqual((await run(['check'])).code, 2);
  assert.strictEqual((await run(['check', '--nope'])).code, 2);
});

// Minimal MCP client: newline-delimited JSON-RPC over the child's stdio.
function mcpClient(args = []) {
  const p = spawn(process.execPath, [CLI, 'mcp', ...args], { stdio: ['pipe', 'pipe', 'ignore'] });
  const waiting = new Map();
  let buf = ''; let nextId = 1;
  p.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const msg = JSON.parse(buf.slice(0, i)); // every stdout line must be a protocol message
      buf = buf.slice(i + 1);
      const w = waiting.get(msg.id);
      if (w) { waiting.delete(msg.id); w(msg); }
    }
  });
  const request = (method, params) => new Promise((resolve) => { const id = nextId++; waiting.set(id, resolve); p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); });
  const call = async (name, args2 = {}) => { const m = await request('tools/call', { name, arguments: args2 }); return { isError: !!m.result.isError, data: m.result.isError ? m.result.content[0].text : JSON.parse(m.result.content[0].text) }; };
  const close = () => new Promise((resolve) => { p.on('close', resolve); p.stdin.end(); });
  return { request, call, close, notify: (method) => p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`) };
}

test('MCP server: handshake, tools, findings, and writes off by default', async () => {
  const c = mcpClient();
  const init = await c.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  assert.strictEqual(init.result.protocolVersion, '2025-06-18');
  assert.strictEqual(init.result.serverInfo.name, 'sparkscope');
  c.notify('notifications/initialized');
  const names = (await c.request('tools/list')).result.tools.map((t) => t.name);
  assert.ok(names.includes('get_findings') && names.includes('diagnostic_report'));
  assert.ok(!names.includes('request_rebirth'), 'no write tool without --allow-write');

  assert.strictEqual((await c.call('get_metrics', { key: 'Plant/Edge1' })).isError, true, 'nothing captured before connecting');
  const conn = await c.call('connect', { url: `127.0.0.1:${port}`, filter: '#' });
  assert.strictEqual(conn.data.connected, true);
  await c.call('wait', { seconds: 1 });
  const nodes = await c.call('list_nodes');
  assert.strictEqual(nodes.data.nodes[0].key, 'Plant/Edge1');
  assert.ok(nodes.data.nodes[0].findings.error >= 4);
  const findings = await c.call('get_findings', { node: 'Plant/Edge1' });
  for (const code of EXPECTED) assert.ok(findings.data.nodes[0].findings.some((f) => f.code === code), `missing ${code}`);
  const metrics = await c.call('get_metrics', { key: 'Plant/Edge1/Pump' });
  assert.strictEqual(metrics.data.metrics[0].name, 'Speed');
  const topics = await c.call('list_topics', { filter: 'site/#' });
  assert.deepStrictEqual(topics.data.topics.map((t) => t.topic), ['site/a/temp']);
  const msgs = await c.call('get_messages', { topic: 'spBv1.0/Plant/DDATA/Edge1/Pump' });
  assert.strictEqual(msgs.data.messages[0].sparkplug.metrics[0].name, 'Speed', 'alias resolved from the DBIRTH');
  assert.strictEqual((await c.call('get_messages', { topic: 'site/a/temp' })).data.messages[0].text, '21.5');
  assert.strictEqual((await c.call('diagnostic_report')).data.summary.healthy, false);

  const refused = await c.request('tools/call', { name: 'request_rebirth', arguments: { group: 'Plant', node: 'Edge1' } });
  assert.ok(refused.error, 'write tool is not callable');
  assert.ok((await c.request('nope/method')).error);
  await c.close();
});

test('MCP server: --allow-write exposes request_rebirth and it reaches the node', async () => {
  const got = new Promise((resolve) => {
    const sub = mqtt.connect({ host: '127.0.0.1', port });
    sub.on('connect', () => sub.subscribe('spBv1.0/Plant/NCMD/Edge1'));
    sub.on('message', (topic, payload) => { sub.end(true); resolve(Payload.decode(payload)); });
  });
  const c = mcpClient(['--allow-write']);
  await c.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  const tools = (await c.request('tools/list')).result.tools;
  assert.strictEqual(tools.find((t) => t.name === 'request_rebirth').annotations.destructiveHint, true);
  await c.call('connect', { url: `127.0.0.1:${port}` });
  await sleep(300);
  const r = await c.call('request_rebirth', { group: 'Plant', node: 'Edge1' });
  assert.strictEqual(r.data.published, 'spBv1.0/Plant/NCMD/Edge1');
  const cmd = await got;
  assert.strictEqual(cmd.metrics[0].name, 'Node Control/Rebirth');
  assert.strictEqual(cmd.metrics[0].boolean_value, true);
  await c.close();
});
