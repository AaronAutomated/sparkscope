'use strict';
// Sparkplug B: payload decoding (Eclipse Tahu schema), alias resolution and a live
// model of every edge node and device seen on the broker.
//
// The schema below is derived from sparkplug_b.proto in Eclipse Tahu
// (https://github.com/eclipse-tahu/tahu), Copyright (c) Cirrus Link Solutions and others,
// made available under the Eclipse Public License 2.0 (https://www.eclipse.org/legal/epl-2.0/).

const protobuf = require('protobufjs');
const zlib = require('zlib');

const PROTO = `
syntax = "proto2";
package org.eclipse.tahu.protobuf;
message Payload {
  message Template {
    message Parameter {
      optional string name = 1;
      optional uint32 type = 2;
      oneof value {
        uint32 int_value = 3; uint64 long_value = 4; float float_value = 5;
        double double_value = 6; bool boolean_value = 7; string string_value = 8;
      }
    }
    optional string version = 1;
    repeated Metric metrics = 2;
    repeated Parameter parameters = 3;
    optional string template_ref = 4;
    optional bool is_definition = 5;
  }
  message DataSet {
    message DataSetValue {
      oneof value {
        uint32 int_value = 1; uint64 long_value = 2; float float_value = 3;
        double double_value = 4; bool boolean_value = 5; string string_value = 6;
      }
    }
    message Row { repeated DataSetValue elements = 1; }
    optional uint64 num_of_columns = 1;
    repeated string columns = 2;
    repeated uint32 types = 3;
    repeated Row rows = 4;
  }
  message PropertyValue {
    optional uint32 type = 1;
    optional bool is_null = 2;
    oneof value {
      uint32 int_value = 3; uint64 long_value = 4; float float_value = 5;
      double double_value = 6; bool boolean_value = 7; string string_value = 8;
      PropertySet propertyset_value = 9; PropertySetList propertysets_value = 10;
    }
  }
  message PropertySet { repeated string keys = 1; repeated PropertyValue values = 2; }
  message PropertySetList { repeated PropertySet propertyset = 1; }
  message MetaData {
    optional bool is_multi_part = 1; optional string content_type = 2; optional uint64 size = 3;
    optional uint64 seq = 4; optional string file_name = 5; optional string file_type = 6;
    optional string md5 = 7; optional string description = 8;
  }
  message Metric {
    optional string name = 1;
    optional uint64 alias = 2;
    optional uint64 timestamp = 3;
    optional uint32 datatype = 4;
    optional bool is_historical = 5;
    optional bool is_transient = 6;
    optional bool is_null = 7;
    optional MetaData metadata = 8;
    optional PropertySet properties = 9;
    oneof value {
      uint32 int_value = 10; uint64 long_value = 11; float float_value = 12;
      double double_value = 13; bool boolean_value = 14; string string_value = 15;
      bytes bytes_value = 16; DataSet dataset_value = 17; Template template_value = 18;
    }
  }
  optional uint64 timestamp = 1;
  repeated Metric metrics = 2;
  optional uint64 seq = 3;
  optional string uuid = 4;
  optional bytes body = 5;
}`;

const root = protobuf.parse(PROTO, { keepCase: true }).root;
const Payload = root.lookupType('org.eclipse.tahu.protobuf.Payload');

const TYPES = [
  'Unknown', 'Int8', 'Int16', 'Int32', 'Int64', 'UInt8', 'UInt16', 'UInt32', 'UInt64', 'Float', 'Double',
  'Boolean', 'String', 'DateTime', 'Text', 'UUID', 'DataSet', 'Bytes', 'File', 'Template', 'PropertySet',
  'PropertySetList', 'Int8Array', 'Int16Array', 'Int32Array', 'Int64Array', 'UInt8Array', 'UInt16Array',
  'UInt32Array', 'UInt64Array', 'FloatArray', 'DoubleArray', 'BooleanArray', 'StringArray', 'DateTimeArray',
];
const typeName = (id) => TYPES[id] || `Type${id}`;
const MESSAGE_TYPES = new Set(['NBIRTH', 'NDEATH', 'DBIRTH', 'DDEATH', 'NDATA', 'DDATA', 'NCMD', 'DCMD']);

const has = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);

// 64-bit values arrive as Long objects. Return a JS number when it is exact, otherwise a string.
function longValue(v, signed) {
  if (v == null) return null;
  if (typeof v === 'number') return v;
  let b = BigInt.asUintN(64, BigInt(v.toString()));
  if (signed) b = BigInt.asIntN(64, b);
  return b >= BigInt(Number.MIN_SAFE_INTEGER) && b <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(b) : b.toString();
}

// A float32 widened to a double prints as 21.100000381469727; give the shortest text that round-trips.
function floatValue(v) {
  if (!Number.isFinite(v)) return String(v);
  for (let p = 6; p <= 9; p++) {
    const s = Number(v.toPrecision(p));
    if (Math.fround(s) === v) return s;
  }
  return v;
}
const doubleValue = (v) => (Number.isFinite(v) ? v : String(v));

function intValue(dt, raw) {
  const v = raw >>> 0;
  if (dt === 1) return (v << 24) >> 24;
  if (dt === 2) return (v << 16) >> 16;
  if (dt === 3) return v | 0;
  return v;
}

function scalar(dt, m) {
  switch (m.value) {
    case 'int_value': return intValue(dt, m.int_value);
    case 'long_value': return longValue(m.long_value, dt === 4);
    case 'float_value': return floatValue(m.float_value);
    case 'double_value': return doubleValue(m.double_value);
    case 'boolean_value': return m.boolean_value;
    case 'string_value': return m.string_value;
    default: return null;
  }
}

function arrayValue(dt, buf) {
  const out = [];
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const each = (size, fn) => { for (let i = 0; i + size <= buf.length; i += size) out.push(fn(i)); };
  const big = (b) => (b >= BigInt(Number.MIN_SAFE_INTEGER) && b <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(b) : b.toString());
  switch (dt) {
    case 22: each(1, (i) => dv.getInt8(i)); break;
    case 23: each(2, (i) => dv.getInt16(i, true)); break;
    case 24: each(4, (i) => dv.getInt32(i, true)); break;
    case 25: each(8, (i) => big(dv.getBigInt64(i, true))); break;
    case 26: each(1, (i) => dv.getUint8(i)); break;
    case 27: each(2, (i) => dv.getUint16(i, true)); break;
    case 28: each(4, (i) => dv.getUint32(i, true)); break;
    case 29: each(8, (i) => big(dv.getBigUint64(i, true))); break;
    case 30: each(4, (i) => floatValue(dv.getFloat32(i, true))); break;
    case 31: each(8, (i) => doubleValue(dv.getFloat64(i, true))); break;
    case 32: {
      if (buf.length < 4) break;
      const n = dv.getUint32(0, true);
      for (let i = 0; i < n && 4 + (i >> 3) < buf.length; i++) out.push(((buf[4 + (i >> 3)] >> (7 - (i & 7))) & 1) === 1);
      break;
    }
    case 33: {
      let start = 0;
      for (let i = 0; i < buf.length; i++) {
        if (buf[i] === 0) { out.push(buf.toString('utf8', start, i)); start = i + 1; }
      }
      if (start < buf.length) out.push(buf.toString('utf8', start));
      break;
    }
    case 34: each(8, (i) => big(dv.getBigInt64(i, true))); break;
    default: return null;
  }
  return out;
}

function propertySet(ps) {
  const out = {};
  const keys = ps.keys || [];
  const values = ps.values || [];
  for (let i = 0; i < keys.length; i++) {
    const pv = values[i];
    if (!pv) { out[keys[i]] = { type: 'Unknown', value: null }; continue; }
    const dt = pv.type || 0;
    let value;
    if (pv.is_null) value = null;
    else if (pv.value === 'propertyset_value') value = propertySet(pv.propertyset_value);
    else if (pv.value === 'propertysets_value') value = (pv.propertysets_value.propertyset || []).map(propertySet);
    else value = scalar(dt, pv);
    out[keys[i]] = { type: typeName(dt), value };
  }
  return out;
}

function dataSet(ds) {
  const types = ds.types || [];
  return {
    columns: ds.columns || [],
    types: types.map(typeName),
    rows: (ds.rows || []).map((r) => (r.elements || []).map((e, i) => scalar(types[i] || 0, e))),
  };
}

function template(t, resolve) {
  const out = {};
  if (has(t, 'version')) out.version = t.version;
  if (has(t, 'template_ref')) out.templateRef = t.template_ref;
  if (has(t, 'is_definition')) out.isDefinition = t.is_definition;
  if (t.parameters && t.parameters.length) {
    out.parameters = t.parameters.map((p) => ({ name: p.name, type: typeName(p.type || 0), value: scalar(p.type || 0, p) }));
  }
  out.metrics = (t.metrics || []).map((m) => metric(m, resolve));
  return out;
}

function metric(m, resolve) {
  const out = {};
  let dt = has(m, 'datatype') ? m.datatype : 0;
  if (has(m, 'name')) out.name = m.name;
  if (has(m, 'alias')) out.alias = longValue(m.alias, false);
  if (!has(m, 'name') && has(m, 'alias') && resolve) {
    const known = resolve(String(out.alias));
    if (known) {
      out.name = known.name;
      out.nameFromAlias = true;
      if (!dt) dt = known.dt;
    }
  }
  out.datatype = typeName(dt);
  out.datatypeId = dt;
  if (has(m, 'timestamp')) out.timestamp = longValue(m.timestamp, false);
  if (m.is_historical) out.isHistorical = true;
  if (m.is_transient) out.isTransient = true;
  if (m.is_null) out.isNull = true;

  if (m.is_null || !m.value) out.value = null;
  else if (m.value === 'bytes_value') {
    const buf = Buffer.from(m.bytes_value);
    const arr = dt >= 22 && dt <= 34 ? arrayValue(dt, buf) : null;
    out.value = arr || { bytes: buf.toString('base64'), length: buf.length };
  } else if (m.value === 'dataset_value') out.value = dataSet(m.dataset_value);
  else if (m.value === 'template_value') out.value = template(m.template_value, resolve);
  else out.value = scalar(dt, m);

  if (m.metadata) {
    const md = {};
    for (const [k, v] of Object.entries(m.metadata)) md[k] = v && typeof v === 'object' ? longValue(v, false) : v;
    out.metadata = md;
  }
  if (m.properties) out.properties = propertySet(m.properties);
  return out;
}

// Decode a Sparkplug B payload. `resolve(aliasString)` maps an alias to { name, dt } when known.
function decodePayload(buf, resolve) {
  if (!buf || buf.length === 0) throw new Error('empty payload');
  let p = Payload.decode(buf);
  let compressed = null;
  if (p.uuid === 'SPBV1.0_COMPRESSED' && p.body && p.body.length) {
    const algo = (p.metrics || []).find((m) => m.name === 'algorithm');
    const name = algo && algo.string_value ? String(algo.string_value).toUpperCase() : 'DEFLATE';
    const body = Buffer.from(p.body);
    let inner;
    try {
      inner = name === 'GZIP' ? zlib.gunzipSync(body) : zlib.inflateSync(body);
    } catch (e) {
      inner = name === 'GZIP' ? zlib.inflateSync(body) : zlib.gunzipSync(body);
    }
    compressed = { algorithm: name, compressedSize: buf.length, size: inner.length };
    p = Payload.decode(inner);
  }
  const out = {};
  if (has(p, 'timestamp')) out.timestamp = longValue(p.timestamp, false);
  if (has(p, 'seq')) out.seq = longValue(p.seq, false);
  if (has(p, 'uuid')) out.uuid = p.uuid;
  if (compressed) out.compressed = compressed;
  out.metrics = (p.metrics || []).map((m) => metric(m, resolve));
  if (has(p, 'body') && p.body.length) out.body = { bytes: Buffer.from(p.body).toString('base64'), length: p.body.length };
  return out;
}

function parseTopic(topic) {
  const p = topic.split('/');
  if (p[0] !== 'spBv1.0' || p.length < 3) return null;
  if (p[1] === 'STATE') return { type: 'STATE', host: p.slice(2).join('/') };
  if (p.length < 4 || !MESSAGE_TYPES.has(p[2])) return null;
  return { group: p[1], type: p[2], node: p[3], device: p.length > 4 ? p.slice(4).join('/') : null };
}

// ---------- encoding (the inverse of the decoder; accepts the same JSON shape it produces) ----------
const TYPE_IDS = new Map(TYPES.map((n, i) => [n.toLowerCase(), i]));
function typeId(t) {
  if (typeof t === 'number' && TYPES[t]) return t;
  const id = TYPE_IDS.get(String(t ?? '').toLowerCase());
  if (id === undefined || id === 0) throw new Error(`unknown datatype "${t}"`);
  return id;
}
const INT_RANGE = { 1: [-128, 127], 2: [-32768, 32767], 3: [-2147483648, 2147483647], 5: [0, 255], 6: [0, 65535], 7: [0, 4294967295] };
function toBig(v, what) {
  try {
    if (typeof v === 'string' && v.trim() === '') throw new Error('empty');
    return BigInt(typeof v === 'number' ? Math.trunc(v) : String(v).trim());
  } catch (e) { throw new Error(`${what}: "${v}" is not an integer`); }
}
function toNumber(v, what) {
  const n = typeof v === 'number' ? v : Number(String(v).trim());
  if (typeof v === 'boolean' || v === null || v === '' || Number.isNaN(n)) {
    if (['NaN', 'Infinity', '-Infinity'].includes(String(v))) return Number(v);
    throw new Error(`${what}: "${v}" is not a number`);
  }
  return n;
}
function toBool(v, what) {
  if (typeof v === 'boolean') return v;
  if (v === 1 || /^(true|1|on)$/i.test(String(v))) return true;
  if (v === 0 || /^(false|0|off)$/i.test(String(v))) return false;
  throw new Error(`${what}: "${v}" is not a boolean`);
}
function toBytes(v, what) {
  if (v && typeof v === 'object' && typeof v.bytes === 'string') return Buffer.from(v.bytes, 'base64');
  if (typeof v === 'string') return Buffer.from(v, 'base64');
  throw new Error(`${what}: expected base64 text or { "bytes": "<base64>" }`);
}
// Writes the scalar into `out` using the field the datatype calls for.
function setScalar(out, dt, v, what) {
  if (dt >= 1 && dt <= 3 || dt >= 5 && dt <= 7) {
    const n = toNumber(v, what);
    const [lo, hi] = INT_RANGE[dt];
    if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`${what}: ${v} is out of range for ${TYPES[dt]} (${lo} to ${hi})`);
    out.int_value = n >>> 0; // negatives travel as 32-bit two's complement
  } else if (dt === 4 || dt === 8 || dt === 13) {
    const b = toBig(v, what);
    if (dt === 4 ? (b < -(2n ** 63n) || b >= 2n ** 63n) : (b < 0n || b >= 2n ** 64n)) throw new Error(`${what}: ${v} is out of range for ${TYPES[dt]}`);
    out.long_value = BigInt.asUintN(64, b).toString();
  } else if (dt === 9) out.float_value = toNumber(v, what);
  else if (dt === 10) out.double_value = toNumber(v, what);
  else if (dt === 11) out.boolean_value = toBool(v, what);
  else if (dt === 12 || dt === 14 || dt === 15) out.string_value = String(v);
  else throw new Error(`${what}: ${TYPES[dt]} cannot be written as a simple value`);
}
function packArray(dt, arr, what) {
  if (!Array.isArray(arr)) throw new Error(`${what}: ${TYPES[dt]} needs a JSON array`);
  const size = { 22: 1, 23: 2, 24: 4, 25: 8, 26: 1, 27: 2, 28: 4, 29: 8, 30: 4, 31: 8, 34: 8 }[dt];
  if (dt === 32) {
    const buf = Buffer.alloc(4 + Math.ceil(arr.length / 8));
    buf.writeUInt32LE(arr.length, 0);
    arr.forEach((b, i) => { if (toBool(b, what)) buf[4 + (i >> 3)] |= 1 << (7 - (i & 7)); });
    return buf;
  }
  if (dt === 33) return Buffer.concat(arr.map((s) => Buffer.from(`${s}\0`, 'utf8')));
  const buf = Buffer.alloc(arr.length * size);
  arr.forEach((v, i) => {
    const o = i * size;
    switch (dt) {
      case 22: buf.writeInt8(toNumber(v, what), o); break;
      case 23: buf.writeInt16LE(toNumber(v, what), o); break;
      case 24: buf.writeInt32LE(toNumber(v, what), o); break;
      case 26: buf.writeUInt8(toNumber(v, what), o); break;
      case 27: buf.writeUInt16LE(toNumber(v, what), o); break;
      case 28: buf.writeUInt32LE(toNumber(v, what), o); break;
      case 30: buf.writeFloatLE(toNumber(v, what), o); break;
      case 31: buf.writeDoubleLE(toNumber(v, what), o); break;
      case 29: buf.writeBigUInt64LE(toBig(v, what), o); break;
      default: buf.writeBigInt64LE(toBig(v, what), o); break; // 25 Int64Array, 34 DateTimeArray
    }
  });
  return buf;
}
function encPropertySet(props, what) {
  const keys = [];
  const values = [];
  for (const [k, p] of Object.entries(props || {})) {
    const pv = p && typeof p === 'object' && 'type' in p ? p : { type: typeof p === 'boolean' ? 'Boolean' : typeof p === 'number' ? (Number.isInteger(p) ? 'Int32' : 'Double') : 'String', value: p };
    const dt = typeId(pv.type);
    const out = { type: dt };
    if (pv.value === null || pv.value === undefined) out.is_null = true;
    else if (dt === 20) out.propertyset_value = encPropertySet(pv.value, `${what}.${k}`);
    else if (dt === 21) out.propertysets_value = { propertyset: pv.value.map((x) => encPropertySet(x, `${what}.${k}`)) };
    else setScalar(out, dt, pv.value, `${what}.${k}`);
    keys.push(k);
    values.push(out);
  }
  return { keys, values };
}
function encMetric(m, i, now) {
  if (!m || typeof m !== 'object') throw new Error(`metric ${i}: expected an object`);
  const what = `metric ${i}${m.name != null ? ` (${m.name})` : ''}`;
  const out = {};
  if (m.name != null && m.name !== '') out.name = String(m.name);
  if (m.alias != null && m.alias !== '') out.alias = BigInt.asUintN(64, toBig(m.alias, `${what} alias`)).toString();
  if (out.name == null && out.alias == null) throw new Error(`${what}: needs a name or an alias`);
  const dt = typeId(m.datatype ?? m.datatypeId ?? m.type);
  out.datatype = dt;
  if (m.timestamp != null && m.timestamp !== '') out.timestamp = toBig(m.timestamp, `${what} timestamp`).toString();
  else if (now != null) out.timestamp = now;
  if (m.isHistorical) out.is_historical = true;
  if (m.isTransient) out.is_transient = true;
  if (m.properties) out.properties = encPropertySet(m.properties, `${what} properties`);
  const v = m.value;
  if (m.isNull || v === null || v === undefined) out.is_null = true;
  else if (dt >= 22 && dt <= 34) out.bytes_value = packArray(dt, v, what);
  else if (dt === 17 || dt === 18) out.bytes_value = toBytes(v, what);
  else if (dt === 16) {
    if (!v || !Array.isArray(v.columns) || !Array.isArray(v.rows)) throw new Error(`${what}: DataSet needs { columns, types, rows }`);
    const types = (v.types || []).map(typeId);
    if (types.length !== v.columns.length) throw new Error(`${what}: DataSet needs one type per column`);
    out.dataset_value = {
      num_of_columns: v.columns.length, columns: v.columns.map(String), types,
      rows: v.rows.map((r, ri) => ({ elements: r.map((c, ci) => { const e = {}; if (c !== null) setScalar(e, types[ci], c, `${what} row ${ri} column ${v.columns[ci]}`); return e; }) })),
    };
  } else if (dt === 19) {
    const t = {};
    if (v.version != null) t.version = String(v.version);
    if (v.templateRef != null) t.template_ref = String(v.templateRef);
    if (v.isDefinition != null) t.is_definition = !!v.isDefinition;
    t.parameters = (v.parameters || []).map((p) => { const o = { name: p.name, type: typeId(p.type) }; if (p.value != null) setScalar(o, o.type, p.value, `${what} parameter ${p.name}`); return o; });
    t.metrics = (v.metrics || []).map((x, xi) => encMetric(x, `${i}.${xi}`, null));
    out.template_value = t;
  } else setScalar(out, dt, v, what);
  return out;
}

// Build a Sparkplug B payload from JSON. With autoTimestamp, missing timestamps are set to now.
function encodePayload(doc, { autoTimestamp = false } = {}) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('expected a JSON object like { "metrics": [ … ] }');
  if (doc.metrics != null && !Array.isArray(doc.metrics)) throw new Error('"metrics" must be an array');
  const now = autoTimestamp ? Date.now() : null;
  const out = {};
  if (doc.timestamp != null && doc.timestamp !== '') out.timestamp = toBig(doc.timestamp, 'timestamp').toString();
  else if (now != null) out.timestamp = now;
  if (doc.seq != null && doc.seq !== '') {
    const seq = toNumber(doc.seq, 'seq');
    if (!Number.isInteger(seq) || seq < 0 || seq > 255) throw new Error('seq must be 0 to 255');
    out.seq = seq;
  }
  if (doc.uuid != null) out.uuid = String(doc.uuid);
  if (doc.body != null) out.body = toBytes(doc.body, 'body');
  out.metrics = (doc.metrics || []).map((m, i) => encMetric(m, i, now));
  return Buffer.from(Payload.encode(Payload.create(out)).finish());
}

function encodeRebirth() {
  const now = Date.now();
  const msg = Payload.create({
    timestamp: now,
    metrics: [{ name: 'Node Control/Rebirth', timestamp: now, datatype: 11, boolean_value: true }],
  });
  return Buffer.from(Payload.encode(msg).finish());
}

function newEntity(kind, group, node, device) {
  return {
    kind, group, node, device,
    key: device == null ? `${group}/${node}` : `${group}/${node}/${device}`,
    online: null, birthSeen: false, birthAt: null, deathAt: null, lastAt: null, lastType: null,
    counts: {}, metrics: new Map(), changed: new Set(), reset: false,
  };
}

class SparkplugState {
  constructor() { this.clear(); }

  clear() {
    this.nodes = new Map();
    this.hosts = new Map();
    this.treeDirty = true;
    this.watched = new Set();
  }

  node(group, name) {
    const key = `${group}/${name}`;
    let n = this.nodes.get(key);
    if (!n) {
      n = newEntity('node', group, name, null);
      Object.assign(n, { aliases: new Map(), devices: new Map(), bdSeq: null, lastSeq: null, seqGaps: 0, issues: new Map(), rebirthAt: null });
      this.nodes.set(key, n);
    }
    return n;
  }

  find(key) {
    for (const n of this.nodes.values()) {
      if (n.key === key) return n;
      if (key.startsWith(n.key + '/')) {
        const d = n.devices.get(key.slice(n.key.length + 1));
        if (d) return d;
      }
    }
    return null;
  }

  // Record a spec problem against a node. Repeats bump a counter instead of piling up.
  issue(node, code, level, text, rx) {
    const prev = node.issues.get(code);
    node.issues.set(code, { code, level, text, count: prev ? prev.count + 1 : 1, at: rx });
    this.treeDirty = true;
  }

  // The user asked this node to rebirth; checkRebirths() flags it if no NBIRTH follows.
  rebirthRequested(group, name, rx) {
    const n = this.node(group, name);
    n.rebirthAt = rx;
    n.issues.delete('rebirth-ignored');
  }

  checkRebirths(now) {
    for (const n of this.nodes.values()) {
      if (n.rebirthAt && now - n.rebirthAt > 10000) {
        n.rebirthAt = null;
        this.issue(n, 'rebirth-ignored', 'error', 'No NBIRTH within 10 s of a rebirth request: the node is not subscribed to its NCMD topic or does not handle "Node Control/Rebirth". Any sequence hiccup will leave it offline in Ignition.', now);
      }
    }
  }

  resolver(group, node) {
    const n = this.nodes.get(`${group}/${node}`);
    return n ? (alias) => n.aliases.get(alias) : null;
  }

  // Decode for display, resolving aliases from the births seen so far.
  decode(topic, payload) {
    const t = parseTopic(topic);
    return decodePayload(payload, t && t.group ? this.resolver(t.group, t.node) : null);
  }

  // Called for every message under spBv1.0/. Returns a short summary for previews.
  ingest(topic, payload, rx, retain) {
    const t = parseTopic(topic);
    if (!t) return { type: null, error: 'not a Sparkplug topic' };
    if (t.type === 'STATE') {
      let online = null;
      let ts = null;
      const text = payload.toString('utf8').trim();
      try {
        const j = JSON.parse(text);
        online = !!j.online;
        ts = j.timestamp ?? null;
      } catch (e) {
        online = /^online$/i.test(text) ? true : /^offline$/i.test(text) ? false : null;
      }
      this.hosts.set(t.host, { host: t.host, online, timestamp: ts, lastAt: rx });
      this.treeDirty = true;
      return { type: 'STATE', host: t.host, online };
    }

    const node = this.node(t.group, t.node);
    let ent = node;
    if (t.device != null) {
      ent = node.devices.get(t.device);
      if (!ent) { ent = newEntity('device', t.group, t.node, t.device); node.devices.set(t.device, ent); }
    }
    ent.lastAt = rx;
    ent.lastType = t.type;
    ent.counts[t.type] = (ent.counts[t.type] || 0) + 1;
    this.treeDirty = true;

    const isCmd = t.type === 'NCMD' || t.type === 'DCMD';
    if (t.type === 'NBIRTH') { node.issues.clear(); node.rebirthAt = null; } // a new session starts clean
    let d;
    try {
      d = decodePayload(payload, (a) => node.aliases.get(a));
    } catch (e) {
      ent.counts.errors = (ent.counts.errors || 0) + 1;
      this.issue(node, 'decode', 'error', `${t.type} payload is not valid Sparkplug B protobuf: ${e.message}`, rx);
      return { type: t.type, error: e.message };
    }
    if (retain) this.issue(node, 'retained', 'warn', `${t.type} was delivered with the retain flag. Sparkplug messages must not be retained: stale lifecycle messages get replayed to every new subscriber.`, rx);
    if (!isCmd && d.timestamp != null && Number(d.timestamp) > 0 && Number(d.timestamp) < 1e11) {
      this.issue(node, 'ts-seconds', 'warn', `${t.type} payload timestamp ${d.timestamp} looks like seconds; Sparkplug timestamps are milliseconds since epoch.`, rx);
    }
    const summary = { type: t.type, metrics: d.metrics.length };
    if (d.seq != null) summary.seq = d.seq;

    if (d.seq != null && t.type !== 'NCMD' && t.type !== 'DCMD' && t.type !== 'NDEATH') {
      if (t.type !== 'NBIRTH' && node.lastSeq != null && d.seq !== (node.lastSeq + 1) % 256) {
        node.seqGaps++;
        summary.seqGap = true;
        this.issue(node, 'seq', 'error', `Sequence gap on ${t.type}${t.device ? ' ' + t.device : ''}: expected ${(node.lastSeq + 1) % 256} but received ${d.seq}. Ignition marks the node stale and requests a rebirth. (A gap can also mean this client missed a message.)`, rx);
      }
      node.lastSeq = d.seq;
    }

    const track = this.watched.has(ent.key);
    switch (t.type) {
      case 'NBIRTH':
      case 'DBIRTH': {
        if (t.type === 'NBIRTH') {
          node.aliases.clear();
          node.seqGaps = 0;
          const bd = d.metrics.find((m) => m.name === 'bdSeq');
          node.bdSeq = bd ? bd.value : null;
          if (!bd) this.issue(node, 'nbirth-bdseq', 'error', 'NBIRTH has no bdSeq metric, so its NDEATH cannot be matched to this session.', rx);
          else if (bd.isHistorical) this.issue(node, 'nbirth-historical', 'error', 'bdSeq in NBIRTH is flagged is_historical. Lifecycle metrics must not be historical.', rx);
          if (d.seq !== 0) this.issue(node, 'nbirth-seq', 'error', `NBIRTH seq is ${d.seq ?? 'missing'}; it must be 0.`, rx);
          if (!d.metrics.some((m) => m.name === 'Node Control/Rebirth')) this.issue(node, 'nbirth-rebirth', 'warn', 'NBIRTH does not declare "Node Control/Rebirth", so hosts cannot ask this node to rebirth.', rx);
        } else if (!node.birthSeen) {
          this.issue(node, 'dbirth-first', 'info', 'DBIRTH seen without an NBIRTH on this connection. If this client connected mid-session that is expected; otherwise NBIRTH must come first.', rx);
        }
        ent.online = true;
        ent.birthSeen = true;
        ent.birthAt = rx;
        ent.metrics.clear();
        ent.changed.clear();
        ent.reset = true;
        for (const m of d.metrics) {
          if (m.alias != null && m.name != null) node.aliases.set(String(m.alias), { name: m.name, dt: m.datatypeId });
          this.setMetric(ent, m, rx, false);
        }
        break;
      }
      case 'NDATA':
      case 'DDATA':
        if (ent.online === null) ent.online = true;
        if (!ent.birthSeen) {
          if (node.birthSeen && t.type === 'DDATA') this.issue(node, `ddata-nobirth:${t.device}`, 'error', `DDATA for device ${t.device} without a DBIRTH in this session. Ignition silently drops it: the device is created from its DBIRTH.`, rx);
          else if (!node.birthSeen) this.issue(node, 'no-birth', 'info', 'Data is arriving but no BIRTH has been seen on this connection, so aliases cannot be resolved to names. Request a rebirth.', rx);
        } else {
          const lost = d.metrics.filter((m) => m.name == null).length;
          if (lost) this.issue(node, 'alias', 'error', `${t.type} used ${lost} alias${lost === 1 ? '' : 'es'} that the BIRTH never defined.`, rx);
        }
        for (const m of d.metrics) this.setMetric(ent, m, rx, track);
        break;
      case 'NDEATH': {
        const bd = d.metrics.find((m) => m.name === 'bdSeq');
        if (!bd) this.issue(node, 'ndeath-bdseq', 'error', 'NDEATH has no bdSeq metric. Hosts cannot match it to a session.', rx);
        else if (bd.isHistorical) this.issue(node, 'ndeath-historical', 'error', 'bdSeq in NDEATH is flagged is_historical. Ignition silently discards the NDEATH and the node stays online forever.', rx);
        if (bd && node.bdSeq != null && String(bd.value) !== String(node.bdSeq)) {
          summary.staleDeath = true;
          this.issue(node, 'ndeath-mismatch', 'error', `NDEATH bdSeq ${bd.value} does not match NBIRTH bdSeq ${node.bdSeq}. Hosts ignore this NDEATH (it is either a stale will from an earlier session, or the will was not staged with the same bdSeq as the NBIRTH).`, rx);
          break;
        }
        node.online = false;
        node.deathAt = rx;
        for (const dev of node.devices.values()) { if (dev.online !== false) { dev.online = false; dev.deathAt = rx; } }
        break;
      }
      case 'DDEATH':
        ent.online = false;
        ent.deathAt = rx;
        break;
      default: break; // NCMD / DCMD are commands, not state
    }
    return summary;
  }

  setMetric(ent, m, rx, track) {
    const k = m.name != null ? m.name : `alias:${m.alias}`;
    const prev = ent.metrics.get(k);
    const rec = {
      k, name: m.name ?? null, alias: m.alias ?? (prev ? prev.alias : null),
      type: m.datatypeId ? m.datatype : prev ? prev.type : m.datatype,
      value: m.value, ts: m.timestamp ?? null, rx, n: prev ? prev.n + 1 : 1,
    };
    if (m.isNull) rec.isNull = true;
    if (m.isHistorical) rec.isHistorical = true;
    if (m.isTransient) rec.isTransient = true;
    const props = m.properties || (prev && prev.props);
    if (props) rec.props = props;
    ent.metrics.set(k, rec);
    if (track) ent.changed.add(k);
  }

  info(e) {
    const out = {
      key: e.key, kind: e.kind, group: e.group, node: e.node, device: e.device, online: e.online,
      birthSeen: e.birthSeen, birthAt: e.birthAt, deathAt: e.deathAt, lastAt: e.lastAt, lastType: e.lastType,
      counts: e.counts, metricCount: e.metrics.size,
    };
    if (e.kind === 'node') Object.assign(out, { bdSeq: e.bdSeq, lastSeq: e.lastSeq, seqGaps: e.seqGaps, issues: [...e.issues.values()] });
    return out;
  }

  tree() {
    const groups = new Map();
    for (const n of this.nodes.values()) {
      if (!groups.has(n.group)) groups.set(n.group, []);
      groups.get(n.group).push({ ...this.info(n), devices: [...n.devices.values()].map((d) => this.info(d)) });
    }
    return {
      groups: [...groups.entries()].map(([group, nodes]) => ({ group, nodes })),
      hosts: [...this.hosts.values()],
    };
  }
}

module.exports = { decodePayload, encodePayload, parseTopic, encodeRebirth, SparkplugState, Payload, TYPES };
