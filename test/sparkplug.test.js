'use strict';
const test = require('node:test');
const assert = require('node:assert');
const zlib = require('zlib');
const { Payload, decodePayload, parseTopic, SparkplugState, encodeRebirth } = require('../server/sparkplug');
const { Store } = require('../server/store');

const enc = (o) => Buffer.from(Payload.encode(Payload.create(o)).finish());

test('scalar datatypes decode to the right JS values', () => {
  const d = decodePayload(enc({ timestamp: 1700000000000, seq: 7, metrics: [
    { name: 'i8', datatype: 1, int_value: 255 },
    { name: 'i16', datatype: 2, int_value: 0xfff4 },
    { name: 'i32', datatype: 3, int_value: 0xffffffff },
    { name: 'i32tahu8', datatype: 1, int_value: 0xffffffff },
    { name: 'u32', datatype: 7, int_value: 4000000000 },
    { name: 'i64', datatype: 4, long_value: '18446744073709551615' },
    { name: 'u64big', datatype: 8, long_value: '9007199254740993' },
    { name: 'f', datatype: 9, float_value: 21.1 },
    { name: 'd', datatype: 10, double_value: 3.141592653589793 },
    { name: 'b', datatype: 11, boolean_value: true },
    { name: 's', datatype: 12, string_value: 'hello' },
    { name: 'nul', datatype: 9, is_null: true },
  ] }));
  const v = Object.fromEntries(d.metrics.map((m) => [m.name, m.value]));
  assert.strictEqual(d.seq, 7);
  assert.strictEqual(d.timestamp, 1700000000000);
  assert.deepStrictEqual(v, { i8: -1, i16: -12, i32: -1, i32tahu8: -1, u32: 4000000000, i64: -1, u64big: '9007199254740993', f: 21.1, d: 3.141592653589793, b: true, s: 'hello', nul: null });
  assert.strictEqual(d.metrics[0].datatype, 'Int8');
});

test('arrays, datasets, properties and templates', () => {
  const bools = Buffer.from([3, 0, 0, 0, 0b10100000]);
  const d = decodePayload(enc({ metrics: [
    { name: 'fa', datatype: 30, bytes_value: Buffer.from(new Float32Array([1.5, 2.25]).buffer) },
    { name: 'ba', datatype: 32, bytes_value: bools },
    { name: 'sa', datatype: 33, bytes_value: Buffer.from('ab\0cd\0') },
    { name: 'ds', datatype: 16, dataset_value: { num_of_columns: 2, columns: ['a', 'b'], types: [3, 12], rows: [{ elements: [{ int_value: 0xffffffff }, { string_value: 'x' }] }] } },
    { name: 'p', datatype: 3, int_value: 1, properties: { keys: ['Quality', 'nested'], values: [{ type: 3, int_value: 192 }, { type: 20, propertyset_value: { keys: ['k'], values: [{ type: 12, string_value: 'v' }] } }] } },
    { name: 't', datatype: 19, template_value: { version: '1', is_definition: false, template_ref: 'Motor', parameters: [{ name: 'hp', type: 3, int_value: 5 }], metrics: [{ name: 'rpm', datatype: 9, float_value: 1750 }] } },
  ] }));
  const v = Object.fromEntries(d.metrics.map((m) => [m.name, m.value]));
  assert.deepStrictEqual(v.fa, [1.5, 2.25]);
  assert.deepStrictEqual(v.ba, [true, false, true]);
  assert.deepStrictEqual(v.sa, ['ab', 'cd']);
  assert.deepStrictEqual(v.ds, { columns: ['a', 'b'], types: ['Int32', 'String'], rows: [[-1, 'x']] });
  assert.deepStrictEqual(d.metrics[4].properties, { Quality: { type: 'Int32', value: 192 }, nested: { type: 'PropertySet', value: { k: { type: 'String', value: 'v' } } } });
  assert.strictEqual(v.t.templateRef, 'Motor');
  assert.strictEqual(v.t.metrics[0].value, 1750);
  assert.deepStrictEqual(v.t.parameters, [{ name: 'hp', type: 'Int32', value: 5 }]);
});

test('compressed payloads are unwrapped', () => {
  const inner = enc({ seq: 3, metrics: [{ name: 'x', datatype: 3, int_value: 5 }] });
  for (const [algo, fn] of [['GZIP', zlib.gzipSync], ['DEFLATE', zlib.deflateSync]]) {
    const d = decodePayload(enc({ uuid: 'SPBV1.0_COMPRESSED', body: fn(inner), metrics: [{ name: 'algorithm', datatype: 12, string_value: algo }] }));
    assert.strictEqual(d.metrics[0].name, 'x');
    assert.strictEqual(d.compressed.algorithm, algo);
  }
});

test('topic parsing', () => {
  assert.deepStrictEqual(parseTopic('spBv1.0/G/DDATA/N/D'), { group: 'G', type: 'DDATA', node: 'N', device: 'D' });
  assert.deepStrictEqual(parseTopic('spBv1.0/G/NBIRTH/N'), { group: 'G', type: 'NBIRTH', node: 'N', device: null });
  assert.deepStrictEqual(parseTopic('spBv1.0/STATE/host1'), { type: 'STATE', host: 'host1' });
  assert.strictEqual(parseTopic('plant/a'), null);
});

test('state: births register aliases, data resolves them, sequence gaps and deaths are tracked', () => {
  const s = new SparkplugState();
  s.ingest('spBv1.0/G/NBIRTH/N', enc({ seq: 0, metrics: [{ name: 'bdSeq', datatype: 8, long_value: 4 }, { name: 'up', alias: 1, datatype: 8, long_value: 0 }] }), 1);
  s.ingest('spBv1.0/G/DBIRTH/N/D', enc({ seq: 1, metrics: [{ name: 'Pressure', alias: 10, datatype: 9, float_value: 1 }] }), 2);
  s.watched = new Set(['G/N/D']);
  const sum = s.ingest('spBv1.0/G/DDATA/N/D', enc({ seq: 2, metrics: [{ alias: 10, float_value: 99.5 }] }), 3);
  assert.deepStrictEqual(sum, { type: 'DDATA', metrics: 1, seq: 2 });
  const dev = s.find('G/N/D');
  assert.strictEqual(dev.metrics.get('Pressure').value, 99.5);
  assert.strictEqual(dev.metrics.get('Pressure').type, 'Float');
  assert.deepStrictEqual([...dev.changed], ['Pressure']);
  const shown = s.decode('spBv1.0/G/DDATA/N/D', enc({ seq: 3, metrics: [{ alias: 10, float_value: 2 }] }));
  assert.strictEqual(shown.metrics[0].name, 'Pressure');
  assert.strictEqual(shown.metrics[0].nameFromAlias, true);

  assert.strictEqual(s.ingest('spBv1.0/G/DDATA/N/D', enc({ seq: 9, metrics: [] }), 4).seqGap, true);
  assert.strictEqual(s.find('G/N').seqGaps, 1);

  assert.strictEqual(s.ingest('spBv1.0/G/NDEATH/N', enc({ metrics: [{ name: 'bdSeq', datatype: 8, long_value: 3 }] }), 5).staleDeath, true);
  assert.strictEqual(s.find('G/N').online, true);
  s.ingest('spBv1.0/G/NDEATH/N', enc({ metrics: [{ name: 'bdSeq', datatype: 8, long_value: 4 }] }), 6);
  assert.strictEqual(s.find('G/N').online, false);
  assert.strictEqual(dev.online, false);

  s.ingest('spBv1.0/STATE/h', Buffer.from('{"online":true,"timestamp":5}'), 7);
  assert.strictEqual(s.tree().hosts[0].online, true);
  assert.strictEqual(s.tree().groups[0].nodes[0].devices[0].key, 'G/N/D');
});

test('rebirth command encodes Node Control/Rebirth = true', () => {
  const d = decodePayload(encodeRebirth());
  assert.strictEqual(d.metrics[0].name, 'Node Control/Rebirth');
  assert.strictEqual(d.metrics[0].value, true);
});

test('garbage payload on a Sparkplug topic reports an error instead of throwing', () => {
  const s = new SparkplugState();
  const r = s.ingest('spBv1.0/G/NDATA/N', Buffer.from('not protobuf at all'), 1);
  assert.ok(r.error);
});

test('store keeps the latest message per topic and enforces history and byte budgets', () => {
  const st = new Store(new SparkplugState(), { budgetBytes: 1000, perTopic: 5 });
  for (let i = 0; i < 20; i++) st.add('a', Buffer.alloc(10, 65), {});
  assert.strictEqual(st.topics.get('a').history.length, 5);
  assert.strictEqual(st.topics.get('a').count, 20);
  st.add('quiet', Buffer.from('{"k":1}'), { retain: true });
  for (let i = 0; i < 50; i++) st.add('big' + (i % 3), Buffer.alloc(300), {});
  assert.ok(st.bytes <= 1000 + 300);
  assert.strictEqual(st.topics.get('quiet').history.length, 1, 'latest message of a quiet topic survives eviction');
  assert.strictEqual(st.find('quiet').kind, 1);
  assert.strictEqual(st.add('bin', Buffer.from([0, 1, 2]), {}).msg.kind, 2);
  let sum = 0;
  for (const t of st.topics.values()) for (const m of t.history) sum += m.size;
  assert.strictEqual(sum, st.bytes);
});

test('health checks flag the spec violations that break Ignition', () => {
  const s = new SparkplugState();
  const codes = () => s.tree().groups[0].nodes[0].issues.map((i) => i.code).sort();
  s.ingest('spBv1.0/G/NBIRTH/N', enc({ timestamp: 1700000000, seq: 3, metrics: [{ name: 'x', alias: 1, datatype: 3, int_value: 1 }] }), 1, true);
  assert.deepStrictEqual(codes(), ['nbirth-bdseq', 'nbirth-rebirth', 'nbirth-seq', 'retained', 'ts-seconds']);
  s.ingest('spBv1.0/G/NBIRTH/N', enc({ timestamp: 1700000000000, seq: 0, metrics: [{ name: 'bdSeq', datatype: 8, long_value: 7 }, { name: 'Node Control/Rebirth', datatype: 11, boolean_value: false }] }), 2, false);
  assert.deepStrictEqual(codes(), [], 'a clean NBIRTH clears earlier issues');
  s.ingest('spBv1.0/G/DDATA/N/D', enc({ seq: 1, metrics: [{ alias: 99, int_value: 1 }] }), 3, false);
  s.ingest('spBv1.0/G/NDEATH/N', enc({ metrics: [{ name: 'bdSeq', datatype: 8, long_value: 8, is_historical: true }] }), 4, false);
  assert.deepStrictEqual(codes(), ['ddata-nobirth:D', 'ndeath-historical', 'ndeath-mismatch']);
  s.rebirthRequested('G', 'N', 1000);
  s.checkRebirths(5000);
  assert.ok(!codes().includes('rebirth-ignored'));
  s.checkRebirths(12000);
  assert.ok(codes().includes('rebirth-ignored'));
});

test('encoder round-trips everything the decoder produces', () => {
  const { encodePayload } = require('../server/sparkplug');
  const doc = { timestamp: 1700000000000, seq: 9, metrics: [
    { name: 'i8', datatype: 'Int8', value: -1 }, { name: 'i16', datatype: 'Int16', value: -12 }, { name: 'i32', datatype: 'Int32', value: -2147483648 },
    { name: 'u32', datatype: 'UInt32', value: 4000000000 }, { name: 'i64', datatype: 'Int64', value: '-9007199254740993' },
    { name: 'u64', datatype: 'UInt64', value: '18446744073709551615' }, { name: 'f', datatype: 'Float', value: 21.1 },
    { name: 'd', datatype: 'Double', value: 3.141592653589793 }, { name: 'b', datatype: 'Boolean', value: true },
    { name: 's', datatype: 'String', value: 'hi' }, { name: 'n', datatype: 'Float', value: null },
    { alias: 7, datatype: 'Boolean', value: false },
    { name: 'fa', datatype: 'FloatArray', value: [1.5, 2.25] }, { name: 'ba', datatype: 'BooleanArray', value: [true, false, true] },
    { name: 'sa', datatype: 'StringArray', value: ['ab', 'cd'] }, { name: 'la', datatype: 'Int64Array', value: [-1, 5] },
    { name: 'ds', datatype: 'DataSet', value: { columns: ['a', 'b'], types: ['Int32', 'String'], rows: [[-1, 'x'], [2, 'y']] } },
    { name: 'p', datatype: 'Int32', value: 1, properties: { Quality: { type: 'Int32', value: 192 }, engUnit: { type: 'String', value: 'psi' } } },
    { name: 't', datatype: 'Template', value: { version: '1', templateRef: 'Motor', isDefinition: false, parameters: [{ name: 'hp', type: 'Int32', value: 5 }], metrics: [{ name: 'rpm', datatype: 'Float', value: 1750 }] } },
  ] };
  const back = decodePayload(encodePayload(doc));
  assert.strictEqual(back.timestamp, doc.timestamp);
  assert.strictEqual(back.seq, 9);
  for (let i = 0; i < doc.metrics.length; i++) {
    const want = doc.metrics[i]; const got = back.metrics[i];
    assert.strictEqual(got.datatype, want.datatype, want.name);
    const strip = (v) => JSON.parse(JSON.stringify(v, (k, x) => (k === 'datatypeId' ? undefined : x)));
    assert.deepStrictEqual(strip(got.value), want.value, `value of ${want.name ?? 'alias metric'}`);
    if (want.properties) assert.deepStrictEqual(got.properties, want.properties);
  }
  assert.strictEqual(back.metrics[11].alias, 7);
  assert.strictEqual(back.metrics[11].name, undefined);
});

test('encoder: auto timestamps, numeric datatype ids, typed strings, and clear errors', () => {
  const { encodePayload } = require('../server/sparkplug');
  const d = decodePayload(encodePayload({ metrics: [{ name: 'x', datatype: 9, value: '12.5' }, { name: 'on', type: 'boolean', value: 'true' }] }, { autoTimestamp: true }));
  assert.ok(Math.abs(d.timestamp - Date.now()) < 5000);
  assert.ok(Math.abs(d.metrics[0].timestamp - Date.now()) < 5000);
  assert.strictEqual(d.metrics[0].value, 12.5);
  assert.strictEqual(d.metrics[1].value, true);
  assert.strictEqual(decodePayload(encodePayload({ metrics: [{ name: 'x', datatype: 'Int32', value: 1 }] })).timestamp, undefined);
  const bad = (doc, re) => assert.throws(() => encodePayload(doc), re);
  bad({ metrics: [{ name: 'x', datatype: 'Int8', value: 300 }] }, /out of range for Int8/);
  bad({ metrics: [{ name: 'x', datatype: 'Int32', value: 'abc' }] }, /not a number/);
  bad({ metrics: [{ name: 'x', datatype: 'Wat', value: 1 }] }, /unknown datatype/);
  bad({ metrics: [{ datatype: 'Int32', value: 1 }] }, /needs a name or an alias/);
  bad({ metrics: [{ name: 'x', datatype: 'UInt64', value: -1 }] }, /out of range/);
  bad([], /expected a JSON object/);
  bad({ seq: 300, metrics: [] }, /seq must be/);
});
