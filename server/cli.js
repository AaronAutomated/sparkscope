#!/usr/bin/env node
'use strict';
// Command line entry point.
//   sparkscope                 start the web server
//   sparkscope check ...       connect, watch for a while, print the health report, exit
//   sparkscope mcp ...         Model Context Protocol server on stdio, for AI assistants

const { version } = require('../package.json');

const HELP = `Sparkscope ${version}

Usage:
  sparkscope                      Start the web server (PORT, HOST, DATA_DIR from the environment)
  sparkscope check [options]      Watch a broker and report Sparkplug B health findings
  sparkscope mcp [options]        Run as an MCP server on stdio for AI assistants

check options:
  --url <address>        Broker, e.g. host:1883, mqtts://host:8883, ws://host:8083/mqtt
  --profile <name>       Use a saved connection profile instead of --url
  --username <name>      Username (overrides the profile)
  --password <text>      Password; prefer the SPARKSCOPE_PASSWORD environment variable
  --filter <topic>       Topic filter to subscribe to; repeatable (default spBv1.0/#)
  --seconds <n>          How long to watch (default 20)
  --rebirth              Ask nodes with no NBIRTH seen to rebirth. This publishes an NCMD.
  --metrics              Include current metric values in the report
  --format <json|text>   Output format (default json)
  --fail-on <level>      Exit 1 when findings reach error, warn or never (default error)
  --insecure             Do not verify the broker's TLS certificate
  --data-dir <path>      Where profiles.json lives (default DATA_DIR or ./data)

mcp options:
  --allow-write          Expose request_rebirth, which publishes to the broker
  --data-dir <path>      Where profiles.json lives

Exit codes for check: 0 healthy, 1 findings at or above --fail-on, 2 could not run.`;

function parseArgs(argv, spec) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const eq = a.indexOf('=');
    const name = a.slice(2, eq < 0 ? undefined : eq);
    const kind = spec[name];
    if (!kind) throw new Error(`Unknown option --${name}`);
    if (kind === 'flag') { out[name] = true; continue; }
    const value = eq < 0 ? argv[++i] : a.slice(eq + 1);
    if (value === undefined) throw new Error(`--${name} needs a value`);
    if (kind === 'list') (out[name] ||= []).push(value); else out[name] = value;
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function check(argv) {
  const { adhocProfile, readProfiles, findProfile, defaultDataDir } = require('./connection');
  const { Session } = require('./session');
  const { reportText } = require('./report');
  const o = parseArgs(argv, { url: 'value', profile: 'value', username: 'value', password: 'value', filter: 'list', seconds: 'value', rebirth: 'flag', metrics: 'flag', format: 'value', 'fail-on': 'value', insecure: 'flag', 'data-dir': 'value' });
  const failOn = o['fail-on'] || 'error';
  const format = o.format || 'json';
  if (!['error', 'warn', 'never'].includes(failOn)) throw new Error('--fail-on must be error, warn or never');
  if (!['json', 'text'].includes(format)) throw new Error('--format must be json or text');
  let seconds = o.seconds === undefined ? 20 : Number(o.seconds);
  if (!Number.isFinite(seconds) || seconds < 1 || seconds > 86400) throw new Error('--seconds must be between 1 and 86400');
  if (o.rebirth) seconds = Math.max(seconds, 14); // long enough to notice a rebirth request that is ignored
  const filters = o.filter && o.filter.length ? o.filter : ['spBv1.0/#'];
  const password = o.password ?? process.env.SPARKSCOPE_PASSWORD;

  let profile;
  if (o.profile) {
    const profiles = readProfiles(o['data-dir'] || defaultDataDir());
    profile = findProfile(profiles, o.profile);
    if (!profile) throw new Error(`No saved profile named "${o.profile}"${profiles.length ? ` (have: ${profiles.map((p) => p.name).join(', ')})` : ''}`);
    profile = { ...profile, tls: { ...profile.tls }, reconnect: false };
    if (o.username) profile.username = o.username;
    if (password) profile.password = password;
    else if (profile.locked.includes('password')) throw new Error(`The password of profile "${profile.name}" was encrypted by the desktop app and cannot be read here. Pass it with SPARKSCOPE_PASSWORD.`);
    if (profile.locked.includes('client key')) throw new Error(`The client key of profile "${profile.name}" was encrypted by the desktop app and cannot be read here.`);
    if (o.insecure) profile.tls.rejectUnauthorized = false;
  } else if (o.url) {
    profile = adhocProfile({ url: o.url, username: o.username, password, rejectUnauthorized: !o.insecure });
  } else {
    throw new Error('Give a broker with --url or a saved profile with --profile');
  }
  profile.subscriptions = filters.map((f) => ({ filter: f, qos: 0 }));

  const session = new Session({ log: (text) => process.stderr.write(`${text}\n`) });
  await session.connect(profile);
  const failed = session.subs.filter((s) => s.state === 'failed');
  if (failed.length === session.subs.length) throw new Error(`The broker refused every subscription: ${failed.map((s) => `${s.filter} (${s.error})`).join(', ')}`);

  const end = Date.now() + seconds * 1000;
  if (o.rebirth) {
    await sleep(Math.min(3000, seconds * 250));
    for (const n of session.sp.nodes.values()) {
      if (!n.birthSeen) await session.requestRebirth(n.group, n.node).catch((e) => process.stderr.write(`Rebirth request failed: ${e.message}\n`));
    }
  }
  await sleep(Math.max(0, end - Date.now()));
  session.sp.checkRebirths(Date.now());
  const report = session.report({ metrics: !!o.metrics });
  session.close();
  process.stdout.write(`${format === 'text' ? reportText(report) : JSON.stringify(report, null, 2)}\n`);
  const f = report.summary.findings;
  return failOn === 'never' ? 0 : f.error || (failOn === 'warn' && f.warn) ? 1 : 0;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === '--help' || cmd === '-h' || cmd === 'help') { console.log(HELP); return 0; }
  if (cmd === '--version' || cmd === '-v') { console.log(version); return 0; }
  if (cmd === 'check') return check(rest);
  if (cmd === 'mcp') {
    const o = parseArgs(rest, { 'allow-write': 'flag', 'data-dir': 'value' });
    await require('./mcp').serve({ allowWrite: !!o['allow-write'], dataDir: o['data-dir'] });
    return null; // keeps running until stdin closes
  }
  if (cmd === undefined || cmd === 'serve') {
    const { start } = require('./index');
    const port = await start();
    console.log(`Sparkscope listening on port ${port}`);
    process.on('SIGTERM', () => process.exit(0));
    process.on('SIGINT', () => process.exit(0));
    return null;
  }
  throw new Error(`Unknown command "${cmd}". Run sparkscope --help.`);
}

main().then((code) => { if (code !== null) process.exit(code); }).catch((e) => {
  process.stderr.write(`sparkscope: ${e.message}\n`);
  process.exit(2);
});
