'use strict';
// Demo: an embedded broker on :18830 plus simulated plain and Sparkplug B traffic.
// Run `npm run demo` (or the desktop app's Tools menu), then connect to mqtt://127.0.0.1:18830.
const net = require('net');
const mqtt = require('mqtt');
const { Payload } = require('./sparkplug');

const PORT = Number(process.env.DEMO_PORT || 18830);
const aedes = require('aedes');

const enc = (obj) => Buffer.from(Payload.encode(Payload.create(obj)).finish());
const rnd = (a, b) => a + Math.random() * (b - a);

function startTraffic(broker) {
  const c = mqtt.connect({ host: '127.0.0.1', port: PORT, clientId: 'demo-sim' });
  const GROUP = 'Permian';
  const NODE = 'Pad-07';
  let seq = 0;
  let bdSeq = 0;
  const next = () => { const s = seq; seq = (seq + 1) % 256; return s; };
  const quality = { keys: ['Quality', 'engUnit'], values: [{ type: 3, int_value: 192 }, { type: 12, string_value: 'psi' }] };

  const nodeMetrics = [
    { name: 'Node Control/Rebirth', alias: 1, datatype: 11, boolean_value: false },
    { name: 'Node Info/Firmware', alias: 2, datatype: 12, string_value: 'edge-2.4.1' },
    { name: 'Node Info/Uptime', alias: 3, datatype: 8, long_value: 0 },
    { name: 'Node Info/CPU Temp', alias: 4, datatype: 9, float_value: 48.2 },
  ];
  const devices = {
    'Separator-1': [
      { name: 'Pressure/Inlet', alias: 10, datatype: 9, float_value: 412.5, properties: quality },
      { name: 'Pressure/Outlet', alias: 11, datatype: 9, float_value: 388.1, properties: quality },
      { name: 'Level/Oil', alias: 12, datatype: 10, double_value: 51.25 },
      { name: 'Level/Water', alias: 13, datatype: 10, double_value: 22.75 },
      { name: 'Valve/Dump Open', alias: 14, datatype: 11, boolean_value: false },
      { name: 'Temp/Ambient', alias: 15, datatype: 2, int_value: (-12 & 0xffff) },
      { name: 'Totals/Volume', alias: 16, datatype: 4, long_value: '9007199254740993' },
      { name: 'Status/Mode', alias: 17, datatype: 12, string_value: 'AUTO' },
      { name: 'Trend/Last5', alias: 18, datatype: 30, bytes_value: Buffer.from(new Float32Array([1.5, 2.5, 3.25, 4, 5.5]).buffer) },
      { name: 'Alarms/Active', alias: 19, datatype: 16, dataset_value: {
        num_of_columns: 3, columns: ['tag', 'severity', 'active'], types: [12, 3, 11],
        rows: [{ elements: [{ string_value: 'HiHi Pressure' }, { int_value: 3 }, { boolean_value: true }] },
          { elements: [{ string_value: 'Lo Level' }, { int_value: 1 }, { boolean_value: false }] }] } },
    ],
    'Flare-KO': [
      { name: 'Level', alias: 30, datatype: 9, float_value: 12.5 },
      { name: 'Pilot/Flame', alias: 31, datatype: 11, boolean_value: true },
      { name: 'Flow/Rate', alias: 32, datatype: 10, double_value: 1432.75 },
    ],
  };

  function birth() {
    seq = 0;
    const now = Date.now();
    c.publish(`spBv1.0/${GROUP}/NBIRTH/${NODE}`, enc({ timestamp: now, seq: next(), metrics: [{ name: 'bdSeq', datatype: 8, long_value: bdSeq, timestamp: now }, ...nodeMetrics.map((m) => ({ ...m, timestamp: now }))] }));
    for (const [dev, metrics] of Object.entries(devices)) {
      c.publish(`spBv1.0/${GROUP}/DBIRTH/${NODE}/${dev}`, enc({ timestamp: now, seq: next(), metrics: metrics.map((m) => ({ ...m, timestamp: now })) }));
    }
  }

  c.on('connect', () => {
    c.subscribe(`spBv1.0/${GROUP}/NCMD/${NODE}`);
    c.subscribe(`spBv1.0/${GROUP}/DCMD/${NODE}/#`);
    c.publish('spBv1.0/STATE/scada-primary', JSON.stringify({ online: true, timestamp: Date.now() }), { retain: true });
    c.publish('plant/site-a/status', 'online', { retain: true });
    c.publish('plant/site-a/config', JSON.stringify({ site: 'A', lines: [1, 2, 3], thresholds: { temp: { hi: 85, lo: 5 }, vibration: 4.2 }, contact: 'ops@example.com' }), { retain: true });
    birth();

    const start = Date.now();
    setInterval(() => {
      const now = Date.now();
      // DATA messages carry aliases only, like a real edge node configured for aliases.
      c.publish(`spBv1.0/${GROUP}/NDATA/${NODE}`, enc({ timestamp: now, seq: next(), metrics: [
        { alias: 3, datatype: 8, long_value: Math.floor((now - start) / 1000), timestamp: now },
        { alias: 4, datatype: 9, float_value: rnd(45, 55), timestamp: now }] }));
      c.publish(`spBv1.0/${GROUP}/DDATA/${NODE}/Separator-1`, enc({ timestamp: now, seq: next(), metrics: [
        { alias: 10, datatype: 9, float_value: rnd(400, 430), timestamp: now },
        { alias: 11, datatype: 9, float_value: rnd(380, 395), timestamp: now },
        { alias: 12, datatype: 10, double_value: rnd(48, 54), timestamp: now }] }));
      c.publish(`spBv1.0/${GROUP}/DDATA/${NODE}/Flare-KO`, enc({ timestamp: now, seq: next(), metrics: [
        { alias: 30, datatype: 9, float_value: rnd(10, 15), timestamp: now },
        { alias: 32, datatype: 10, double_value: rnd(1400, 1500), timestamp: now }] }));
    }, 1000);

    setInterval(() => {
      for (const line of [1, 2, 3]) {
        c.publish(`plant/site-a/line${line}/telemetry`, JSON.stringify({ ts: new Date().toISOString(), temperature: +rnd(60, 80).toFixed(2), vibration: +rnd(0.5, 4).toFixed(3), state: 'RUNNING', counters: { good: Math.floor(rnd(1000, 2000)), scrap: Math.floor(rnd(0, 20)) } }));
        c.publish(`plant/site-a/line${line}/temperature`, rnd(60, 80).toFixed(2));
      }
      c.publish('plant/site-b/gateway/raw', Buffer.from([0x01, 0x02, 0x00, 0xff, 0x10, Math.floor(rnd(0, 255)), 0x7f, 0x00]));
    }, 700);
  });

  // Commands: rebirth on NCMD, and metric writes on DCMD (applied, then echoed back in a DDATA).
  c.on('message', (topic, payload) => {
    try {
      const p = Payload.decode(payload);
      const parts = topic.split('/');
      if (parts[2] === 'NCMD' && p.metrics.some((m) => m.name === 'Node Control/Rebirth' && m.boolean_value)) { console.log('rebirth requested'); return birth(); }
      const dev = devices[parts[4]];
      if (parts[2] !== 'DCMD' || !dev) return undefined;
      const now = Date.now();
      const changed = [];
      for (const m of p.metrics) {
        const target = dev.find((x) => (m.name ? x.name === m.name : String(x.alias) === String(m.alias)));
        if (!target || !m.value) continue;
        for (const k of ['int_value', 'long_value', 'float_value', 'double_value', 'boolean_value', 'string_value']) delete target[k];
        target[m.value] = m[m.value];
        changed.push({ alias: target.alias, datatype: target.datatype, [m.value]: m[m.value], timestamp: now });
        console.log(`write ${parts[4]}/${target.name} = ${m[m.value]}`);
      }
      if (changed.length) c.publish(`spBv1.0/${GROUP}/DDATA/${NODE}/${parts[4]}`, enc({ timestamp: now, seq: next(), metrics: changed }));
    } catch (e) { /* ignore */ }
    return undefined;
  });
  // Mosquitto-style broker statistics so the Broker Status tab has something to show.
  const sysStart = Date.now();
  let sysMsgs = 0;
  const sys = (t, v) => broker.publish({ topic: `$SYS/broker/${t}`, payload: Buffer.from(String(v)), qos: 0, retain: true }, () => {});
  setInterval(() => {
    sysMsgs += 17;
    sys('version', 'mosquitto version 2.0.18 (simulated)'); sys('uptime', `${Math.floor((Date.now() - sysStart) / 1000)} seconds`);
    sys('clients/connected', broker.connectedClients); sys('clients/total', broker.connectedClients); sys('clients/maximum', 4);
    sys('subscriptions/count', 6); sys('retained messages/count', 3); sys('messages/received', sysMsgs); sys('messages/sent', sysMsgs * 2);
    sys('load/messages/received/1min', (rnd(900, 1100)).toFixed(2)); sys('load/messages/sent/1min', (rnd(1800, 2200)).toFixed(2));
    sys('bytes/received', sysMsgs * 91); sys('bytes/sent', sysMsgs * 190); sys('heap/current', Math.floor(rnd(900000, 1100000)));
  }, 2000);
  c.on('error', (e) => console.error('sim error', e.message));
}

let running = null;
function startDemo() {
  if (running) return running;
  running = new Promise((resolve, reject) => {
    const broker = aedes();
    const srv = net.createServer(broker.handle);
    srv.once('error', (e) => { running = null; reject(e); });
    srv.listen(PORT, '127.0.0.1', () => { startTraffic(broker); resolve(PORT); });
  });
  return running;
}

if (require.main === module) startDemo().then((port) => console.log(`Demo broker on mqtt://127.0.0.1:${port}`));
module.exports = { startDemo, PORT };
