'use strict';
// Shared by the web/desktop server, the command line and the MCP server:
// turning a profile (saved or ad-hoc) into MQTT connection options.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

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

// Profile -> { opts for mqtt.connect, url for display (never contains credentials), clientId }.
function mqttOptions(p) {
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
  return { opts, url, clientId };
}

// Saved profiles for the command line and MCP server. Secrets the desktop app encrypted with the
// OS credential store cannot be read outside the app; those come back empty with `locked` set.
function readProfiles(dataDir) {
  let list;
  try { list = JSON.parse(fs.readFileSync(path.join(dataDir, 'profiles.json'), 'utf8')); } catch (e) { return []; }
  if (!Array.isArray(list)) return [];
  const sealed = (v) => typeof v === 'string' && v.startsWith('enc:');
  return list.map((p) => {
    const tls = { ...(p.tls || {}) };
    const out = { ...p, tls, locked: [] };
    if (sealed(out.password)) { out.password = ''; out.locked.push('password'); }
    if (sealed(tls.key)) { tls.key = ''; out.locked.push('client key'); }
    if (sealed(tls.passphrase)) { tls.passphrase = ''; }
    return out;
  });
}
function findProfile(profiles, ref) {
  const want = String(ref).toLowerCase();
  return profiles.find((p) => p.id === ref) || profiles.find((p) => String(p.name).toLowerCase() === want) || null;
}
const defaultDataDir = () => process.env.DATA_DIR || path.join(__dirname, '..', 'data');

const versionName = (v) => (v === 5 ? '5' : v === 3 ? '3.1' : '3.1.1');

module.exports = { adhocProfile, mqttOptions, versionName, readProfiles, findProfile, defaultDataDir };
