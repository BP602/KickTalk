// Test-only Electron entry for the Playwright specs. It installs the isolation guards, then runs the built main process
// (out/main/index.js), so no window exists before the guards are in place:
//   - windows are only ever shown with showInactive(); show() is routed through it and focus() is a no-op. Calls are
//     counted on globalThis.__ktE2eWindowCalls so specs can assert the app never asked for focus. Gamescope itself
//     focuses a window when it maps, so compositor focus is not asserted;
//   - http/https/ws/wss requests to non-loopback hosts are cancelled, and a proxy to a closed port is set as a backstop;
//   - the realtime transport is given no rooms, so it never connects to Kick.
const { existsSync } = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, ipcMain, session } = require('electron');

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const loopbackRedirects = new Map();
globalThis.__ktE2eLoopbackRedirects = loopbackRedirects;
const windowCalls = { show: 0, showInactive: 0, focus: 0 };
globalThis.__ktE2eWindowCalls = windowCalls;

const originalShowInactive = BrowserWindow.prototype.showInactive;
// Assignment to a non-writable prototype member fails silently in sloppy-mode code, so each override is installed with
// defineProperty and read back; a failed override stops the run before any window opens.
const overrides = {
  show() {
    windowCalls.show += 1;
    this.showInactive();
  },
  showInactive() {
    windowCalls.showInactive += 1;
    originalShowInactive.call(this);
  },
  focus() {
    windowCalls.focus += 1;
  },
};
for (const [name, fn] of Object.entries(overrides)) {
  Object.defineProperty(BrowserWindow.prototype, name, { value: fn, writable: true, configurable: true });
  if (BrowserWindow.prototype[name] !== fn) throw new Error(`BrowserWindow.prototype.${name} override did not take effect`);
}

app.commandLine.appendSwitch('proxy-server', 'http://127.0.0.1:9');

const isolate = () => session.defaultSession.webRequest.onBeforeRequest(
  { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
  (details, callback) => {
    const redirectURL = loopbackRedirects.get(details.url);
    if (redirectURL && LOOPBACK_HOSTS.has(new URL(redirectURL).hostname)) {
      return callback({ redirectURL });
    }
    callback({ cancel: !LOOPBACK_HOSTS.has(new URL(details.url).hostname) });
  },
);
app.whenReady().then(() => {
  isolate();
  // Specs can retain a network fixture preload in their throwaway profile across app.restart().
  const filePath = path.join(app.getPath('userData'), 'e2e-preload.cjs');
  if (existsSync(filePath)) session.defaultSession.registerPreloadScript({ type: 'frame', filePath });
});

require(path.join(__dirname, '..', '..', 'out', 'main', 'index.js'));

// The app installs its own listener (the image request guard) when ready, and a session keeps only one, so isolation
// goes back on after it, before the event loop can deliver any request.
app.whenReady().then(isolate);

ipcMain.removeHandler('kick:realtime:set-rooms');
ipcMain.handle('kick:realtime:set-rooms', () => []);
