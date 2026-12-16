// Connection profiles: toolbar picker, connect/disconnect, and the profile editor dialog.
import { $, esc, toast } from './util.js';

const DEFAULT_PORT = { mqtt: 1883, mqtts: 8883, ws: 8083, wss: 8084 };

export function initProfiles(app) {
  const sel = $('#profileSel');
  const dlg = $('#profileDlg');
  const form = $('#pfForm');
  let editing = null; // profile id being edited, or null for a new one
  let connectAfterSave = false;

  const current = () => app.state.profiles.find((p) => p.id === sel.value);

  function renderToolbar() {
    const { profiles, conn } = app.state;
    const keep = conn.state !== 'disconnected' && conn.profileId ? conn.profileId : (sel.value || localStorage.getItem('profile'));
    sel.innerHTML = profiles.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
    if (profiles.some((p) => p.id === keep)) sel.value = keep;
    const busy = conn.state !== 'disconnected';
    $('#btnConnect').disabled = busy || !profiles.length;
    $('#btnQuick').disabled = busy;
    $('#btnDisconnect').disabled = !busy;
    sel.disabled = busy;
    const led = $('#led');
    led.className = `led ${conn.state === 'connected' ? 'connected' : conn.state === 'connecting' ? 'connecting' : conn.error ? 'error' : ''}`;
    led.title = conn.state;
    const info = $('#connInfo');
    info.className = conn.error && conn.state !== 'connected' ? 'error' : '';
    info.textContent = conn.state === 'connected' ? `Connected · ${conn.url} · ${conn.clientId}`
      : conn.state === 'connecting' ? `Connecting to ${conn.url}…${conn.error ? ` (${conn.error})` : ''}`
        : conn.error ? `Disconnected — ${conn.error}` : '';
  }

  app.on('profiles', (m) => { app.state.profiles = m.profiles; renderToolbar(); if (dlg.open) renderList(); });
  app.on('conn', (m) => { app.state.conn = m.conn; renderToolbar(); });
  sel.onchange = () => localStorage.setItem('profile', sel.value);
  $('#btnConnect').onclick = () => { if (current()) { localStorage.setItem('profile', sel.value); app.send({ t: 'connect', id: sel.value }); } };
  $('#btnDisconnect').onclick = () => app.send({ t: 'disconnect' });

  // ----- quick connect (ad-hoc, nothing saved) -----
  const quick = $('#quickDlg');
  const qf = $('#quickForm');
  $('#btnQuick').onclick = () => { qf.url.value = localStorage.getItem('quick.url') || ''; qf.password.value = ''; quick.showModal(); qf.url.focus(); };
  $('#quickCancel').onclick = () => quick.close();
  qf.onsubmit = (e) => {
    e.preventDefault();
    localStorage.setItem('quick.url', qf.url.value.trim());
    app.send({ t: 'connectAdhoc', url: qf.url.value, username: qf.username.value, password: qf.password.value, filter: qf.filter.value.trim() || '#', version: Number(qf.version.value), rejectUnauthorized: qf.rejectUnauthorized.checked });
    quick.close();
  };

  // ----- editor -----
  function renderList() {
    $('#pfList').innerHTML = app.state.profiles.map((p) => `<div class="pf${p.id === editing ? ' sel' : ''}" data-id="${esc(p.id)}">${esc(p.name)}<small>${esc(p.protocol)}://${esc(p.host)}:${p.port}</small></div>`).join('')
      + (editing === null ? '<div class="pf sel">New profile<small>not saved yet</small></div>' : '');
  }
  function toggleSections() {
    const proto = form.protocol.value;
    const tlsOn = proto === 'mqtts' || proto === 'wss';
    for (const el of form.querySelectorAll('[data-show=ws]')) el.hidden = !proto.startsWith('ws');
    form.useTls.checked = tlsOn;
    $('#pfTls').disabled = !tlsOn;
    $('#pfTlsHint').textContent = tlsOn ? '' : 'Tick to switch this profile to mqtts:// (or wss://) and set the CA and client certificates.';
  }
  function fill(p) {
    editing = p ? p.id : null;
    const d = p || { name: '', protocol: 'mqtt', host: '', port: 1883, path: '', clientId: '', username: '', keepalive: 60, clean: true, reconnect: true, version: 4, tls: { rejectUnauthorized: true }, subscriptions: [{ filter: '#', qos: 0 }] };
    const tls = d.tls || {};
    form.name.value = d.name; form.protocol.value = d.protocol; form.host.value = d.host; form.port.value = d.port;
    form.path.value = d.path || ''; form.clientId.value = d.clientId || ''; form.version.value = String(d.version || 4);
    form.keepalive.value = d.keepalive ?? 60; form.clean.checked = d.clean !== false; form.reconnect.checked = d.reconnect !== false;
    form.username.value = d.username || '';
    form.password.value = ''; form.password.placeholder = d.hasPassword ? '•••••••• (saved — leave blank to keep)' : '';
    form.clearPassword.checked = false; $('#pfClearPwWrap').hidden = !d.hasPassword;
    form.rejectUnauthorized.checked = tls.rejectUnauthorized !== false; form.servername.value = tls.servername || '';
    form.ca.value = tls.ca || ''; form.cert.value = tls.cert || '';
    form.key.value = ''; form.key.placeholder = tls.hasKey ? 'A key is saved — leave blank to keep it' : 'PEM — only for mutual TLS';
    form.passphrase.value = ''; form.passphrase.placeholder = tls.hasPassphrase ? 'saved — leave blank to keep' : 'only if the key file is encrypted';
    form.subscriptions.value = (d.subscriptions || []).map((s) => (s.qos ? `${s.filter} ${s.qos}` : s.filter)).join('\n');
    toggleSections();
    renderList();
  }
  function collect() {
    const subscriptions = form.subscriptions.value.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
      const m = l.match(/^(.*\S)\s+([012])$/);
      return m ? { filter: m[1], qos: Number(m[2]) } : { filter: l, qos: 0 };
    });
    return {
      id: editing, name: form.name.value.trim(), protocol: form.protocol.value, host: form.host.value.trim(), port: Number(form.port.value),
      path: form.path.value.trim(), clientId: form.clientId.value.trim(), version: Number(form.version.value), keepalive: Number(form.keepalive.value),
      clean: form.clean.checked, reconnect: form.reconnect.checked, username: form.username.value, password: form.password.value,
      clearPassword: form.clearPassword.checked,
      tls: { rejectUnauthorized: form.rejectUnauthorized.checked, servername: form.servername.value.trim(), ca: form.ca.value.trim(), cert: form.cert.value.trim(), key: form.key.value.trim(), passphrase: form.passphrase.value },
      subscriptions,
    };
  }
  function save(thenConnect) {
    if (!form.reportValidity()) return;
    connectAfterSave = thenConnect;
    app.send({ t: 'saveProfile', profile: collect() });
  }
  app.on('profileSaved', (m) => {
    editing = m.id;
    const p = app.state.profiles.find((x) => x.id === m.id);
    if (p) fill(p);
    sel.value = m.id; localStorage.setItem('profile', m.id);
    toast('Profile saved');
    if (connectAfterSave) { connectAfterSave = false; dlg.close(); app.send({ t: 'connect', id: m.id }); }
  });

  $('#btnProfiles').onclick = () => { fill(current() || null); dlg.showModal(); };
  $('#pfClose').onclick = () => dlg.close();
  $('#pfNew').onclick = () => fill(null);
  $('#pfDup').onclick = () => { const p = app.state.profiles.find((x) => x.id === editing); if (p) { fill({ ...p, id: null, name: `${p.name} copy`, hasPassword: false, tls: { ...p.tls, hasKey: false, hasPassphrase: false } }); editing = null; renderList(); toast('Copy made — re-enter the password, then Save'); } };
  $('#pfDel').onclick = () => {
    const p = app.state.profiles.find((x) => x.id === editing);
    if (p && confirm(`Delete the profile "${p.name}"?`)) { app.send({ t: 'deleteProfile', id: p.id }); fill(app.state.profiles.find((x) => x.id !== p.id) || null); }
  };
  $('#pfList').onclick = (e) => { const el = e.target.closest('.pf[data-id]'); if (el) fill(app.state.profiles.find((p) => p.id === el.dataset.id)); };
  $('#pfGen').onclick = () => { form.clientId.value = `sparkscope-${Math.random().toString(16).slice(2, 10)}`; };
  form.protocol.onchange = () => { form.port.value = DEFAULT_PORT[form.protocol.value]; toggleSections(); };
  form.useTls.onchange = () => {
    const ws = form.protocol.value.startsWith('ws');
    const before = form.protocol.value;
    form.protocol.value = form.useTls.checked ? (ws ? 'wss' : 'mqtts') : (ws ? 'ws' : 'mqtt');
    // Move the port only if it was still the default for the old protocol.
    if (Number(form.port.value) === DEFAULT_PORT[before]) form.port.value = DEFAULT_PORT[form.protocol.value];
    toggleSections();
  };
  form.onsubmit = (e) => { e.preventDefault(); save(false); };
  $('#pfSaveConnect').onclick = () => save(true);

  let fileTarget = null;
  form.addEventListener('click', (e) => { const b = e.target.closest('[data-file]'); if (b) { fileTarget = b.dataset.file; $('#pfFile').click(); } });
  $('#pfFile').onchange = async (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f || !fileTarget) return;
    const text = await f.text();
    if (!text.includes('-----BEGIN')) return toast(`${f.name} is not a PEM file. Convert DER / PFX files to PEM first (openssl x509 -inform der …, or openssl pkcs12 -in file.pfx -nodes).`, 'error');
    form[fileTarget].value = text.trim();
    return toast(`Loaded ${f.name}`);
  };
}
