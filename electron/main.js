'use strict';
// Desktop shell: runs the Sparkscope server inside the app on a private localhost port
// and shows it in a window. Nothing leaves the machine except the MQTT connection itself.
const { app, BrowserWindow, Menu, shell, dialog, safeStorage } = require('electron');
const crypto = require('crypto');
const path = require('path');

let win = null;
let url = null;
const REPO = 'https://github.com/AaronAutomated/sparkscope';

if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

function createWindow() {
  win = new BrowserWindow({
    width: 1500, height: 950, minWidth: 900, minHeight: 600, title: 'Sparkscope',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    autoHideMenuBar: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.loadURL(url);
  win.on('closed', () => { win = null; });
  // Links never navigate the app window away; they open in the system browser.
  win.webContents.setWindowOpenHandler(({ url: target }) => { shell.openExternal(target); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, target) => { if (!target.startsWith(url.split('?')[0])) { e.preventDefault(); shell.openExternal(target); } });
}

// Menu actions drive the same controls as the toolbar, so the two can never disagree.
const ui = (js) => () => { if (win) win.webContents.executeJavaScript(js, true).catch(() => {}); };
const press = (id) => ui(`document.getElementById(${JSON.stringify(id)}).click()`);
const tab = (name) => ui(`document.querySelector('#tabs button[data-tab="${name}"]').click()`);
const open = (target) => () => shell.openExternal(target);

async function startDemo() {
  try {
    const port = await require('../server/demo').startDemo();
    require('../server/index').connectTo({ name: 'demo broker', host: '127.0.0.1', port });
  } catch (e) {
    dialog.showErrorBox('Demo broker', `Could not start the demo broker: ${e.message}`);
  }
}

function about() {
  dialog.showMessageBox(win, {
    type: 'info', title: 'About Sparkscope', buttons: ['OK'],
    message: `Sparkscope ${app.getVersion()}`,
    detail: [
      'MQTT client and topic explorer with a Sparkplug B decoder.',
      '',
      `Electron ${process.versions.electron} · Chromium ${process.versions.chrome} · Node ${process.versions.node}`,
      `Data folder: ${app.getPath('userData')}`,
      '',
      '© 2026 Onyx Automation LLC · onyxautomation.ai',
      'Source-available under the PolyForm Shield License 1.0.0.',
    ].join('\n'),
  });
}

function buildMenu() {
  const tabs = [['explorer', 'Topics'], ['subscribe', 'Subscribe'], ['sparkplug', 'Sparkplug'], ['publish', 'Publish'], ['status', 'Broker Status'], ['log', 'Log']];
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: '&File', submenu: [
      { label: 'Open Data Folder', click: () => shell.openPath(app.getPath('userData')) },
      { type: 'separator' },
      { role: 'quit', label: 'Exit' },
    ] },
    { label: '&Edit', submenu: [
      { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
      { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }, { type: 'separator' },
      { label: 'Filter', accelerator: 'CmdOrCtrl+F', click: ui(`(() => { const el = document.querySelector('.tab.on input[type=search]'); if (el) { el.focus(); el.select(); } })()`) },
    ] },
    { label: '&Connection', submenu: [
      { label: 'Connect', accelerator: 'CmdOrCtrl+Shift+C', click: press('btnConnect') },
      { label: 'Disconnect', accelerator: 'CmdOrCtrl+Shift+D', click: press('btnDisconnect') },
      { label: 'Quick Connect…', accelerator: 'CmdOrCtrl+K', click: press('btnQuick') },
      { type: 'separator' },
      { label: 'Connection Profiles…', accelerator: 'CmdOrCtrl+,', click: press('btnProfiles') },
      { type: 'separator' },
      { label: 'Clear Captured Data…', click: press('btnClear') },
    ] },
    { label: '&View', submenu: [
      ...tabs.map(([name, label], i) => ({ label, accelerator: `CmdOrCtrl+${i + 1}`, click: tab(name) })),
      { type: 'separator' },
      { label: 'Toggle Light / Dark Theme', accelerator: 'CmdOrCtrl+Shift+L', click: press('btnTheme') },
      { type: 'separator' },
      { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'resetZoom' }, { role: 'togglefullscreen' },
      { type: 'separator' },
      { role: 'reload' }, { role: 'toggleDevTools' },
    ] },
    { label: '&Tools', submenu: [
      { label: 'Copy Diagnostic Report', accelerator: 'CmdOrCtrl+Shift+R', click: press('spDiag') },
      { type: 'separator' },
      { label: 'Start Demo Broker and Connect', sublabel: 'Simulated Sparkplug traffic on this machine', click: startDemo },
    ] },
    { label: '&Help', submenu: [
      { label: 'Documentation', accelerator: 'F1', click: open(`${REPO}#readme`) },
      { label: 'Sparkplug B Notes and Health Checks', click: open(`${REPO}/blob/main/docs/SPARKPLUG.md`) },
      { label: 'Releases', click: open(`${REPO}/releases`) },
      { label: 'Report an Issue', click: open(`${REPO}/issues`) },
      { label: 'Licence', click: open(`${REPO}/blob/main/LICENSE.md`) },
      { label: 'Third-Party Notices', click: open(`${REPO}/blob/main/THIRD-PARTY-NOTICES.md`) },
      { type: 'separator' },
      { label: 'Onyx Automation Website', click: open('https://onyxautomation.ai') },
      { type: 'separator' },
      { label: 'About Sparkscope', click: about },
    ] },
  ]));
}

app.whenReady().then(async () => {
  const token = crypto.randomBytes(24).toString('hex');
  let canSeal = false;
  try { canSeal = safeStorage.isEncryptionAvailable(); } catch (e) { canSeal = false; }
  const { start } = require('../server/index');
  const port = await start({
    port: 0, host: '127.0.0.1', dataDir: app.getPath('userData'), token,
    // Saved passwords and client keys are encrypted with the OS credential store when it is available.
    encrypt: canSeal ? (text) => safeStorage.encryptString(text).toString('base64') : null,
    decrypt: canSeal ? (text) => safeStorage.decryptString(Buffer.from(text, 'base64')) : null,
  });
  url = `http://127.0.0.1:${port}/?k=${token}`;
  buildMenu();
  createWindow();
  app.on('activate', () => { if (!win) createWindow(); });
}).catch((e) => { dialog.showErrorBox('Sparkscope', `Could not start: ${e.stack || e.message}`); app.quit(); });

app.on('window-all-closed', () => app.quit());
