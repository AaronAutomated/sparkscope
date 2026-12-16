'use strict';
// Desktop shell: runs the Sparkscope server inside the app on a private localhost port
// and shows it in a window. Nothing leaves the machine except the MQTT connection itself.
const { app, BrowserWindow, Menu, shell, dialog, safeStorage } = require('electron');
const crypto = require('crypto');
const path = require('path');

let win = null;
let url = null;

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

function buildMenu() {
  const demo = async () => {
    try {
      const { startDemo } = require('../server/demo');
      const port = await startDemo();
      require('../server/index').connectTo({ name: 'demo broker', host: '127.0.0.1', port });
    } catch (e) {
      dialog.showErrorBox('Demo broker', `Could not start the demo broker: ${e.message}`);
    }
  };
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'File', submenu: [{ label: 'Open data folder', click: () => shell.openPath(app.getPath('userData')) }, { type: 'separator' }, { role: 'quit' }] },
    { label: 'Edit', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    { label: 'View', submenu: [{ role: 'reload' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'resetZoom' }, { type: 'separator' }, { role: 'togglefullscreen' }, { role: 'toggleDevTools' }] },
    { label: 'Tools', submenu: [{ label: 'Start demo broker and connect (simulated traffic)', click: demo }] },
    { label: 'Help', submenu: [{ label: `Sparkscope ${app.getVersion()}`, enabled: false }, { label: '© 2026 Onyx Automation', enabled: false }, { type: 'separator' }, { label: 'onyxautomation.ai', click: () => shell.openExternal('https://onyxautomation.ai') }] },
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
