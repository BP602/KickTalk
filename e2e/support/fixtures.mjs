// Playwright fixture for the built Electron app. Every launch is isolated: only the runner's Gamescope or Xvfb display
// (inherited DISPLAY dropped; see e2e/support/display.mjs), a fresh profile under .scratch/e2e, and the guards in
// e2e/support/electron-entry.cjs. Teardown signals only the app's own process group and fails the test if any of it
// survives.
import { _electron as electron, expect, test as base } from '@playwright/test';
import { createWriteStream, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { REPO, terminateProcessGroup, waitFor } from '../../scripts/lib/isolated-gui-smoke.mjs';
import { isolatedDisplay } from './display.mjs';

export { expect };

const ENTRY = path.join(REPO, 'e2e', 'support', 'electron-entry.cjs');
const ELECTRON = path.join(REPO, 'node_modules', 'electron', 'dist', 'electron');
// Mirrors DROPPED_ENV in scripts/lib/isolated-gui-smoke.mjs (not exported there): the app never inherits DISPLAY.
const DROPPED_ENV = /^(OTEL_|MAIN_VITE_|VITE_|NODE_OPTIONS$|ELECTRON_RENDERER_URL$|(HTTPS?|ALL|NO)_PROXY$|DISPLAY$)/i;
// Synthetic and offline: telemetry and notifications off, no auto-update check against GitHub.
const SEED_CONFIG = {
  telemetry: { enabled: false },
  notifications: { enabled: false, sound: false },
  general: { autoUpdate: false, showTabImages: true, animateEmotes: false },
};
export const readStore = profile => JSON.parse(readFileSync(path.join(profile, 'config.json'), 'utf8'));

// Under headless Gamescope a show:false window that is not yet mapped may never fire ready-to-show, so the app never
// shows it. If the window the URL fragment names is still hidden after a short grace period, the harness calls
// showInactive() on it, the same non-focusing call the tab-avatar driver makes on the main window.
export const windowVisible = (electronApp, fragment) => electronApp.evaluate(({ BrowserWindow }, match) =>
  BrowserWindow.getAllWindows().find(win => win.webContents.getURL().includes(match))?.isVisible() ?? false, fragment);

// The main window is shown by the app on ready-to-show; a reused card that never shows
// itself must fail instead of being shown here, which would mask the app never presenting it.
async function showIfHidden(electronApp, fragment, { failIfHidden = false } = {}) {
  const shown = await waitFor(`${fragment} visible`, () => windowVisible(electronApp, fragment), { timeoutMs: 3000 })
    .then(() => true, () => false);
  if (!shown) {
    if (failIfHidden) throw new Error(`window ${fragment} never showed itself`);
    await electronApp.evaluate(({ BrowserWindow }, match) => BrowserWindow.getAllWindows()
      .find(win => win.webContents.getURL().includes(match))?.showInactive(), fragment);
  }
}

// Returns the first Electron window whose URL contains `fragment` (e.g. 'settings.html').
export async function windowMatching(electronApp, fragment) {
  // A window already open when this is called is a reused window: the app must
  // show it itself. A fresh window gets the showInactive fallback for headless
  // ready-to-show, which may never fire for a show:false window.
  const reused = electronApp.windows().some(win => win.url().includes(fragment));
  const page = await waitFor(`window ${fragment}`, () => electronApp.windows().find(win => win.url().includes(fragment)), { timeoutMs: 20000 });
  await showIfHidden(electronApp, fragment, { failIfHidden: reused });
  await page.waitForLoadState('domcontentloaded');
  return page;
}

// A lightweight dialog can destroy its renderer before Chromium acknowledges mouse-up.
// Check real pointer actionability first, then let the button close its own window on the next frame.
export async function closeDialog(page, button = page.getByRole('button', { name: 'Close', exact: true })) {
  await button.click({ trial: true });
  await Promise.all([
    page.waitForEvent('close'),
    button.evaluate(element => { requestAnimationFrame(() => element.click()); }),
  ]);
}

export const test = base.extend({
  // Playwright's fixture signature requires the destructuring slot even though this fixture has no dependencies.
  // eslint-disable-next-line no-empty-pattern
  app: async ({}, use, testInfo) => {
    const display = isolatedDisplay();
    // The runner names a folder per run, so two runs of one spec never share a profile.
    const dir = path.join(process.env.KT_E2E_DIR || path.join(REPO, '.scratch', 'e2e'), testInfo.title.replace(/\W+/g, '-'));
    rmSync(dir, { recursive: true, force: true });
    const profile = path.join(dir, 'profile');
    mkdirSync(profile, { recursive: true });
    writeFileSync(path.join(profile, 'config.json'), JSON.stringify(SEED_CONFIG));
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !DROPPED_ENV.test(key))),
      ...display.appEnv,
      TMPDIR: dir,
      NODE_ENV: 'production',
      // Node-context HTTP (axios in main and preload) bypasses Chromium's request filter; this closed-port proxy
      // keeps it off the network, as --proxy-server does for Chromium in electron-entry.cjs.
      HTTP_PROXY: 'http://127.0.0.1:9',
      HTTPS_PROXY: 'http://127.0.0.1:9',
      NO_PROXY: '127.0.0.1,localhost,::1',
    };
    let stopApp;
    const stop = async () => {
      const cleanup = stopApp;
      stopApp = undefined;
      await cleanup?.();
    };
    const launch = async () => {
      const electronApp = await electron.launch({
        executablePath: ELECTRON,
        args: [ENTRY, `--user-data-dir=${profile}`, ...display.args],
        cwd: dir,
        env,
        timeout: 60000,
      });
      const child = electronApp.process();
      const log = createWriteStream(path.join(dir, 'app.log'), { flags: 'a' });
      child.stdout?.pipe(log);
      child.stderr?.pipe(log);
      child.once('exit', (code, signal) => log.write(`\n[exit] code=${code} signal=${signal}\n`));
      stopApp = async () => {
        await electronApp.close().catch(() => {});
        const teardown = await terminateProcessGroup(child);
        log.end();
        if (!teardown.groupGone) throw new Error(`app process group still alive after close (signals: ${teardown.signals.join(',') || 'none'})`);
      };
      const page = await electronApp.firstWindow();
      await showIfHidden(electronApp, 'index.html');
      await page.waitForLoadState('domcontentloaded');
      return { electronApp, page };
    };
    const restart = async () => {
      await stop();
      return launch();
    };
    try {
      await use({ ...await launch(), profile, restart });
    } finally {
      await stop();
    }
  },
});
