'use strict';
// In-memory message store: every topic seen, its latest message and a bounded history.

const KIND = { TEXT: 0, JSON: 1, BINARY: 2, SPARKPLUG: 3, EMPTY: 4 };

function classify(payload) {
  if (payload.length === 0) return { kind: KIND.EMPTY, preview: '' };
  const head = payload.subarray(0, 512);
  for (let i = 0; i < head.length; i++) {
    const c = head[i];
    if (c < 9 || (c > 13 && c < 32)) return { kind: KIND.BINARY, preview: `<binary, ${payload.length} bytes>` };
  }
  const text = payload.toString('utf8', 0, Math.min(payload.length, 400));
  if (text.includes('�') && payload.length <= 400) return { kind: KIND.BINARY, preview: `<binary, ${payload.length} bytes>` };
  const preview = text.replace(/\s+/g, ' ').slice(0, 160);
  const first = preview.trimStart()[0];
  return { kind: first === '{' || first === '[' ? KIND.JSON : KIND.TEXT, preview };
}

function sparkplugPreview(s) {
  if (s.error) return `${s.type || 'Sparkplug'} · decode failed: ${s.error}`;
  if (s.type === 'STATE') return `STATE · ${s.online === true ? 'ONLINE' : s.online === false ? 'OFFLINE' : '?'}`;
  let out = s.type;
  if (s.seq != null) out += ` · seq ${s.seq}`;
  out += ` · ${s.metrics} metric${s.metrics === 1 ? '' : 's'}`;
  if (s.seqGap) out += ' · SEQ GAP';
  return out;
}

class Store {
  constructor(sparkplug, { budgetBytes = 256 * 1024 * 1024, perTopic = 100 } = {}) {
    this.sp = sparkplug;
    this.budget = budgetBytes;
    this.perTopic = perTopic;
    this.clear();
  }

  clear() {
    this.topics = new Map();
    this.queue = [];
    this.head = 0;
    this.bytes = 0;
    this.total = 0;
    this.nextId = 1;
    this.sp.clear();
  }

  add(topic, payload, packet) {
    const ts = Date.now();
    const msg = {
      id: this.nextId++, topic, ts, payload, size: payload.length,
      qos: packet.qos || 0, retain: !!packet.retain, dup: !!packet.dup,
      props: packet.properties || null, gone: false,
    };
    if (topic.startsWith('spBv1.0/')) {
      msg.sp = this.sp.ingest(topic, payload, ts, msg.retain);
      msg.kind = msg.sp.type === 'STATE' ? KIND.JSON : KIND.SPARKPLUG;
      msg.preview = sparkplugPreview(msg.sp);
    } else {
      Object.assign(msg, classify(payload));
    }

    let t = this.topics.get(topic);
    if (!t) {
      t = { topic, count: 0, history: [] };
      this.topics.set(topic, t);
    }
    t.count++;
    t.history.push(msg);
    this.total++;
    this.bytes += msg.size;
    this.queue.push(msg);
    if (t.history.length > this.perTopic) this.drop(t.history.shift());

    // Over budget: evict the oldest messages anywhere, but never a topic's latest one.
    while (this.bytes > this.budget && this.head < this.queue.length) {
      const old = this.queue[this.head++];
      if (old.gone) continue;
      const ot = this.topics.get(old.topic);
      if (!ot || ot.history.length <= 1 || ot.history[0] !== old) continue;
      ot.history.shift();
      this.drop(old);
    }
    if (this.head > 50000 && this.head > this.queue.length / 2) {
      this.queue = this.queue.slice(this.head);
      this.head = 0;
    }
    return { msg, t };
  }

  drop(msg) {
    msg.gone = true;
    this.bytes -= msg.size;
    msg.payload = null;
  }

  find(topic, id) {
    const t = this.topics.get(topic);
    if (!t) return null;
    if (id == null) return t.history[t.history.length - 1] || null;
    return t.history.find((m) => m.id === id) || null;
  }
}

module.exports = { Store, KIND };
