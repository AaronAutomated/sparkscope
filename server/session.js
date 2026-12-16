'use strict';
// A self-contained MQTT session without the web server: one connection, its message store
// and Sparkplug state. Used by the command line and the MCP server.

const mqtt = require('mqtt');
const { Store } = require('./store');
const { SparkplugState, encodeRebirth } = require('./sparkplug');
const { mqttOptions } = require('./connection');
const { buildReport } = require('./report');

class Session {
  constructor({ budgetBytes = 64 * 1024 * 1024, log = () => {} } = {}) {
    this.sp = new SparkplugState();
    this.store = new Store(this.sp, { budgetBytes });
    this.log = log;
    this.client = null;
    this.generation = 0;
    this.subs = [];
    this.startedAt = null;
    this.conn = { state: 'disconnected', name: null, url: null, error: null, since: null, clientId: null };
    this.timer = setInterval(() => this.sp.checkRebirths(Date.now()), 1000);
    this.timer.unref();
  }

  get connected() { return !!(this.client && this.client.connected); }

  // Resolves once the broker accepted the connection and every subscription was answered.
  connect(profile, { timeoutMs = 15000 } = {}) {
    this.disconnect();
    if (!profile.host) return Promise.reject(new Error(`Profile "${profile.name}" has no broker address`));
    const gen = ++this.generation;
    const mine = () => gen === this.generation;
    const { opts, url, clientId } = mqttOptions(profile);
    opts.connectTimeout = timeoutMs;
    this.store.clear();
    this.subs = (profile.subscriptions || []).map((s) => ({ filter: s.filter, qos: s.qos || 0, state: 'pending', error: null }));
    this.conn = { state: 'connecting', name: profile.name, url, error: null, since: Date.now(), clientId };
    this.startedAt = null;
    this.log(`Connecting to ${url} as ${clientId}`);
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err) => {
        this.conn.error = err.message;
        if (settled) return;
        settled = true;
        if (mine()) this.disconnect();
        this.conn.error = err.message;
        reject(err);
      };
      let c;
      try { c = mqtt.connect(opts); } catch (e) { fail(e); return; }
      this.client = c;
      const guard = setTimeout(() => fail(new Error(`No answer from ${url} within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs + 500);
      c.on('connect', () => {
        if (!mine()) return;
        clearTimeout(guard);
        this.conn.state = 'connected'; this.conn.error = null; this.conn.since = Date.now();
        if (!this.startedAt) this.startedAt = Date.now();
        this.log(`Connected to ${url}`);
        Promise.all(this.subs.map((s) => this.subscribe(s.filter, s.qos).catch(() => null))).then(() => {
          if (settled) return;
          settled = true;
          resolve({ url, clientId, subscriptions: this.subs });
        });
      });
      c.on('message', (topic, payload, packet) => { if (mine()) this.store.add(topic, payload, packet); });
      c.on('reconnect', () => { if (mine()) this.conn.state = 'connecting'; });
      c.on('close', () => {
        if (!mine()) return;
        if (this.conn.state === 'connected') this.log('Connection closed');
        this.conn.state = profile.reconnect && settled ? 'connecting' : 'disconnected';
        if (!settled) fail(new Error(this.conn.error || `Connection to ${url} was closed by the broker`));
      });
      c.on('error', (err) => { if (mine()) { this.log(`Connection error: ${err.message}`); fail(err); } });
    });
  }

  subscribe(filter, qos = 0) {
    let s = this.subs.find((x) => x.filter === filter);
    if (!s) { s = { filter, qos, state: 'pending', error: null }; this.subs.push(s); }
    s.qos = qos; s.state = 'pending'; s.error = null;
    if (!this.connected) return Promise.reject(new Error('Not connected'));
    return new Promise((resolve, reject) => {
      this.client.subscribe(filter, { qos }, (err, granted) => {
        const g = granted && granted[0];
        if (err || (g && g.qos >= 128)) {
          s.state = 'failed';
          s.error = err ? err.message : `broker refused (reason ${g.qos})`;
          this.log(`Subscribe ${filter} failed: ${s.error}`);
          reject(new Error(`Subscribe ${filter} failed: ${s.error}`));
        } else {
          s.state = 'active';
          resolve(s);
        }
      });
    });
  }

  // Publishes an NCMD with Node Control/Rebirth = true. This is a write to a live system.
  requestRebirth(group, node) {
    if (!this.connected) return Promise.reject(new Error('Not connected'));
    const topic = `spBv1.0/${group}/NCMD/${node}`;
    this.sp.rebirthRequested(group, node, Date.now());
    return new Promise((resolve, reject) => {
      this.client.publish(topic, encodeRebirth(), { qos: 0, retain: false }, (err) => {
        if (err) reject(err); else { this.log(`Sent rebirth request to ${topic}`); resolve(topic); }
      });
    });
  }

  disconnect() {
    this.generation++;
    if (this.client) {
      try { this.client.end(true); } catch (e) { /* already closed */ }
      this.client = null;
    }
    for (const s of this.subs) if (s.state === 'active') s.state = 'pending';
    this.conn.state = 'disconnected';
  }

  report(options = {}) {
    return buildReport({ sp: this.sp, store: this.store, conn: this.conn, subs: this.subs, startedAt: this.startedAt, ...options });
  }

  close() { this.disconnect(); clearInterval(this.timer); }
}

module.exports = { Session };
