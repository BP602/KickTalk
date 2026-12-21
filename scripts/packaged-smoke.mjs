#!/usr/bin/env node
// Smoke test for PACKAGED builds (NSIS-installed exe, portable exe, DMG-installed .app), driven by
// .github/workflows/packaged-smoke.yml. Unlike e2e/ it launches the real installed binary (no test entry, no network
// guards, no seeded config) with a fresh isolated user-data dir, and it talks to Kick's public API and realtime
// transport. No login, no sends.
//
//   node scripts/packaged-smoke.mjs run    --root R --label L --exe PATH [--launcher electron|cdp]
//                                          [--channels a,b,c] [--chat-timeout 120] [--stable-seconds 10] [--strict-chat]
//   node scripts/packaged-smoke.mjs item   --root R --label L --id ID --title T --status pass|fail|info|untested
//                                          [--detail TEXT] [--soft]
//   node scripts/packaged-smoke.mjs report --root R [--expect labelA,labelB] [--enforce]
//
// Results are one JSON file per checklist item under <root>/<label>/items/. `report` merges them into
// <root>/report.json and <root>/summary.md (appended to $GITHUB_STEP_SUMMARY when set) and, with --enforce, exits 1 on
// any hard failure or missing label. Items flagged soft (update check, live public chat) are reported as soft failures
// and do not fail the job unless --strict-chat / KT_SMOKE_STRICT_CHAT=1 makes the chat item hard.
//
// Launchers: `electron` uses Playwright's _electron.launch (gives main-process access: version, log path, clean quit).
// `cdp` starts the binary itself with --remote-debugging-port and attaches over CDP; it exists for the Windows portable
// exe, whose launcher stub may not hand its stdio to the extracted app, which _electron.launch needs.
//
// Display: Windows and macOS runs use the runner's own session and are refused outside CI (GITHUB_ACTIONS) unless
// KT_SMOKE_ALLOW_DESKTOP=1. A Linux run (local validation only) requires the Xvfb/Gamescope isolation of
// e2e/support/display.mjs, so it can never reach the maintainer's desktop.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { _electron as electron, chromium } from '@playwright/test';
import { REPO, sleep, terminateProcessGroup, waitFor } from './lib/isolated-gui-smoke.mjs';
import { isolatedDisplay } from '../e2e/support/display.mjs';

const DEFAULT_CHANNELS = ['xqc', 'adinross', 'trainwreckstv', 'amouranth', 'kaicenat'];
const MIN_ROWS = 3;
const ENV_DROPPED = /^(ELECTRON_RUN_AS_NODE$|ELECTRON_ENABLE_|NODE_OPTIONS$|OTEL_|MAIN_VITE_|PRELOAD_VITE_|RENDERER_VITE_|VITE_|ELECTRON_RENDERER_URL$|DISPLAY$)/i;

// ---- helpers --------------------------------------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) { args._.push(arg); continue; }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) args[arg.slice(2)] = true;
    else { args[arg.slice(2)] = next; i++; }
  }
  return args;
}

const clip = (text, max = 300) => {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
};

// Tokens do not belong in artifacts; the run is unauthenticated, but the realtime transport still obtains anonymous JWTs.
const REDACTIONS = [
  [/eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g, '[jwt]'],
  [/\b(bearer|token|authorization|cookie|set-cookie|x-xsrf-token|api[_-]?key)\b(["']?\s*[:=]\s*["']?|\s+)[^\s"',;]+/gi, '$1$2[redacted]'],
];
const redact = text => REDACTIONS.reduce((out, [pattern, to]) => out.replace(pattern, to), String(text));

function itemWriter(root, label) {
  const dir = path.join(root, label, 'items');
  fs.mkdirSync(dir, { recursive: true });
  let seq = 0;
  return (id, title, status, detail = '', extra = {}) => {
    const record = { id, title, status, detail: redact(String(detail)).slice(0, 4000), ...extra };
    const name = `${String(Date.now()).padStart(14, '0')}-${String(++seq).padStart(3, '0')}-${id}.json`;
    fs.writeFileSync(path.join(dir, name), JSON.stringify(record, null, 2));
    console.log(`[${label}] ${status.toUpperCase()}${extra.soft ? ' (soft)' : ''} ${id}: ${clip(record.detail, 160)}`);
    return record;
  };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function killTree(child) {
  if (!child?.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  await terminateProcessGroup(child);
}

function findFiles(dir, name, depth = 4) {
  const found = [];
  const visit = (current, left) => {
    let entries = [];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const file = path.join(current, entry.name);
      if (entry.isDirectory() && left > 0) visit(file, left - 1);
      else if (entry.isFile() && entry.name === name) found.push(file);
    }
  };
  visit(dir, depth);
  return found;
}

// ---- launching ------------------------------------------------------------------------------------------------------

function displayFor(env = process.env) {
  if (process.platform === 'linux') return isolatedDisplay(env);
  if (!env.GITHUB_ACTIONS && env.KT_SMOKE_ALLOW_DESKTOP !== '1') {
    throw new Error('packaged smoke refused: it opens real windows on the current desktop. Run it in GitHub Actions, or set KT_SMOKE_ALLOW_DESKTOP=1.');
  }
  return { kind: 'runner-desktop', appEnv: {}, args: [] };
}

const appEnvFor = display => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !ENV_DROPPED.test(key))),
  ...display.appEnv,
});

// Returns { kind, child, exited, windows(), firstWindow(), main(fn, arg) | null, quit(), dispose() }.
async function launchSession({ exe, launcher, profile, logsDir, tag, display, extraArgs }) {
  fs.mkdirSync(logsDir, { recursive: true });
  const stdio = fs.createWriteStream(path.join(logsDir, `${tag}-stdio.log`));
  const env = appEnvFor(display);
  const args = [`--user-data-dir=${profile}`, ...display.args, ...extraArgs];

  if (launcher === 'cdp') {
    const port = await freePort();
    const child = spawn(exe, [...args, `--remote-debugging-port=${port}`], {
      env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.pipe(stdio);
    child.stderr.pipe(stdio);
    const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
    const spawnFailed = new Promise((_, reject) => child.once('error', reject));
    await Promise.race([spawnFailed, waitFor('the DevTools endpoint', async () => (await fetch(`http://127.0.0.1:${port}/json/version`)).ok, { timeoutMs: 90000 })]);
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    const context = browser.contexts()[0];
    return {
      kind: 'cdp', child, exited,
      windows: () => context.pages(),
      firstWindow: () => waitFor('a window', () => context.pages().find(page => page.url().includes('index.html')), { timeoutMs: 60000 }),
      main: null,
      async quit() {
        const session = await browser.newBrowserCDPSession();
        await session.send('Browser.close').catch(() => {});
      },
      async dispose() {
        await browser.close().catch(() => {});
        await killTree(child);
        stdio.end();
      },
    };
  }

  const electronApp = await electron.launch({ executablePath: exe, args, env, timeout: 90000 });
  const child = electronApp.process();
  child.stdout?.pipe(stdio);
  child.stderr?.pipe(stdio);
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  return {
    kind: 'electron', child, exited,
    windows: () => electronApp.windows(),
    firstWindow: () => electronApp.firstWindow(),
    main: (fn, arg) => electronApp.evaluate(fn, arg),
    async quit() {
      await electronApp.evaluate(({ app }) => app.quit()).catch(() => {});
    },
    async dispose() {
      await killTree(child);
      stdio.end();
    },
  };
}

// Waits for the app to leave by itself after quit(); returns { clean, code, signal, ms }.
async function awaitExit(session, timeoutMs = 20000) {
  const started = Date.now();
  const outcome = await Promise.race([session.exited, sleep(timeoutMs).then(() => null)]);
  if (!outcome) return { clean: false, forced: true, ms: Date.now() - started };
  return { clean: outcome.code === 0, forced: false, code: outcome.code, signal: outcome.signal, ms: Date.now() - started };
}

// ---- the smoke run --------------------------------------------------------------------------------------------------

async function run(args) {
  const root = path.resolve(args.root);
  const label = String(args.label);
  const exe = path.resolve(args.exe);
  const launcher = args.launcher === 'cdp' ? 'cdp' : 'electron';
  const channels = String(args.channels || process.env.KT_SMOKE_CHANNELS || DEFAULT_CHANNELS.join(',')).split(',').map(name => name.trim()).filter(Boolean);
  const chatTimeoutMs = Number(args['chat-timeout'] || 120) * 1000;
  const stableMs = Number(args['stable-seconds'] || 10) * 1000;
  const strictChat = Boolean(args['strict-chat']) || process.env.KT_SMOKE_STRICT_CHAT === '1';
  const extraArgs = (process.env.KT_SMOKE_APP_ARGS || '').split(/\s+/).filter(Boolean);
  const shots = path.join(root, label, 'screenshots');
  const logsDir = path.join(root, label, 'logs');
  fs.mkdirSync(shots, { recursive: true });
  const item = itemWriter(root, label);
  const display = displayFor();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'kt-packaged-smoke-'));

  const shot = async (page, name, options = {}) => {
    try {
      await page.screenshot({ path: path.join(shots, `${name}.png`), ...options });
    } catch (error) {
      console.log(`[${label}] screenshot ${name} failed: ${clip(error.message, 120)}`);
    }
  };

  if (!fs.existsSync(exe)) {
    item('launch', 'Installed binary launches', 'fail', `executable not found: ${exe}`);
    return;
  }

  const errors = { pageerror: 0, consoleError: 0, crash: 0, samples: [] };
  const watch = page => {
    page.on('pageerror', error => { errors.pageerror++; if (errors.samples.length < 4) errors.samples.push(clip(error.message, 160)); });
    page.on('console', message => { if (message.type() === 'error') errors.consoleError++; });
    page.on('crash', () => { errors.crash++; });
  };

  let session;
  const open = async tag => {
    const started = Date.now();
    session = await launchSession({ exe, launcher, profile, logsDir, tag, display, extraArgs });
    const page = await session.firstWindow();
    watch(page);
    return { page, ms: Date.now() - started };
  };
  const stdioTail = tag => {
    try { return clip(fs.readFileSync(path.join(logsDir, `${tag}-stdio.log`), 'utf8').split('\n').slice(-12).join(' | '), 700); } catch { return ''; }
  };

  // 1. Launch and cold start ------------------------------------------------------------------------------------------
  let page;
  let mainInfo = null;
  try {
    const opened = await open('run1');
    page = opened.page;
    item('launch', 'Binary launches and opens a window', 'pass',
      `${path.basename(exe)} (${fs.statSync(exe).size} bytes) via ${session.kind} launcher, first window after ${opened.ms} ms`);
  } catch (error) {
    item('launch', 'Binary launches and opens a window', 'fail', `${clip(error.message, 500)} | app output: ${stdioTail('run1')}`);
    await session?.dispose().catch(() => {});
    return;
  }

  try {
    await page.locator('.chatPageContainer').waitFor({ state: 'visible', timeout: 45000 });
    await shot(page, '01-cold-start');
    if (session.main) {
      mainInfo = await session.main(({ app }) => ({
        name: app.getName(), version: app.getVersion(), isPackaged: app.isPackaged,
        electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node,
        arch: process.arch, userData: app.getPath('userData'), logs: app.getPath('logs'),
      }));
    }
    const detail = mainInfo
      ? `app ${mainInfo.name} ${mainInfo.version}, isPackaged=${mainInfo.isPackaged}, Electron ${mainInfo.electron}, Chromium ${mainInfo.chrome}, ${mainInfo.arch}`
      : 'chat shell rendered (main-process details unavailable over CDP)';
    item('cold-start', 'Cold start renders the chat shell on a fresh profile', mainInfo && !mainInfo.isPackaged ? 'fail' : 'pass',
      mainInfo && !mainInfo.isPackaged ? `app.isPackaged is false: ${detail}` : detail);
  } catch (error) {
    await shot(page, '01-cold-start-failed');
    item('cold-start', 'Cold start renders the chat shell on a fresh profile', 'fail', `${clip(error.message, 300)} | app output: ${stdioTail('run1')}`);
    await session.dispose();
    return;
  }

  // 2. No crash while idle --------------------------------------------------------------------------------------------
  {
    const until = Date.now() + stableMs;
    let exitedEarly = null;
    session.exited.then(result => { exitedEarly = result; });
    while (Date.now() < until && !exitedEarly && !errors.crash && !page.isClosed()) await sleep(500);
    const failed = exitedEarly || errors.crash || page.isClosed();
    item('stability', `App stays up for ${stableMs / 1000} s after start`, failed ? 'fail' : 'pass',
      failed
        ? `exited=${JSON.stringify(exitedEarly)} rendererCrashes=${errors.crash} windowClosed=${page.isClosed()}`
        : `no exit or renderer crash; page errors=${errors.pageerror}, console errors=${errors.consoleError}${errors.samples.length ? `, first: ${errors.samples.join(' || ')}` : ''}`);
  }

  // 3. Signed-out shell ------------------------------------------------------------------------------------------------
  try {
    await page.locator('.titleBarSignInBtn').waitFor({ state: 'visible', timeout: 15000 });
    await page.locator('.titleBarSettingsBtn').waitFor({ state: 'visible', timeout: 15000 });
    const rooms = await page.locator('.chatroomStreamer').count();
    item('signed-out-shell', 'Signed-out shell: sign-in and settings controls, no saved rooms on a fresh profile', rooms === 0 ? 'pass' : 'fail', `saved room tabs: ${rooms}`);
  } catch (error) {
    item('signed-out-shell', 'Signed-out shell: sign-in and settings controls, no saved rooms on a fresh profile', 'fail', clip(error.message, 300));
  }

  // 4. Settings dialog -------------------------------------------------------------------------------------------------
  try {
    await page.locator('.titleBarSettingsBtn').click();
    const settings = await waitFor('settings window', () => session.windows().find(win => win.url().includes('settings.html')), { timeoutMs: 20000 });
    await settings.waitForLoadState('domcontentloaded');
    await settings.locator('.settingsDialogHeader').waitFor({ state: 'visible', timeout: 15000 });
    const header = clip(await settings.locator('.settingsDialogHeader').innerText(), 60);
    await shot(settings, '02-settings');
    await settings.locator('.settingsDialogCloseBtn').click();
    await waitFor('settings window closed', () => settings.isClosed(), { timeoutMs: 10000 });
    item('settings-dialog', 'Settings dialog opens and closes', header.includes('Settings') ? 'pass' : 'fail', `header: "${header}"`);
  } catch (error) {
    await shot(page, '02-settings-failed');
    item('settings-dialog', 'Settings dialog opens and closes', 'fail', clip(error.message, 300));
  }

  // 5. Update check ----------------------------------------------------------------------------------------------------
  const logFile = () => {
    const candidates = [
      mainInfo && path.join(mainInfo.logs, 'main.log'),
      path.join(profile, 'logs', 'main.log'),
      ...findFiles(profile, 'main.log'),
      path.join(os.homedir(), 'Library', 'Logs', mainInfo?.name || 'kicktalk', 'main.log'),
    ].filter(Boolean);
    return candidates.find(file => fs.existsSync(file));
  };
  const updaterLines = () => {
    const file = logFile();
    if (!file) return null;
    return fs.readFileSync(file, 'utf8').split('\n').filter(line => line.includes('[Auto Updater]')).map(line => clip(line, 220));
  };
  try {
    const result = await Promise.race([
      page.evaluate(() => window.app.update.checkForUpdates()),
      sleep(60000).then(() => ({ success: false, error: 'no result within 60 s' })),
    ]);
    await sleep(1500);
    const lines = updaterLines();
    const text = (lines || []).join('\n');
    const outcome = /Update available/.test(text) ? 'update-available'
      : /Update not available/.test(text) ? 'update-not-available'
        : /Update error|Error checking/.test(text) ? 'error' : 'no-result-logged';
    const ok = result?.success === true && /Checking for update/.test(text) && outcome !== 'error';
    item('update-check', 'Update check runs against the GitHub release feed', ok ? 'pass' : 'fail',
      `IPC result: ${JSON.stringify({ success: result?.success, error: result?.error ? clip(result.error, 160) : undefined })}; logged outcome: ${outcome}; `
      + (lines ? `updater log lines (${lines.length}): ${lines.slice(-8).join(' | ')}` : 'no main.log found'),
      { soft: true });
  } catch (error) {
    item('update-check', 'Update check runs against the GitHub release feed', 'fail', clip(error.message, 300), { soft: true });
  }

  // 6. Public chat -----------------------------------------------------------------------------------------------------
  const added = [];
  const chatTitle = 'Unauthenticated public Kick chat: channels add, inbound rows render';
  try {
    const attempts = [];
    for (const channel of channels) {
      const entry = { channel, added: false };
      attempts.push(entry);
      try {
        const before = await page.locator('.chatroomStreamer').count();
        await page.locator('.titleBarAddChatroomBtn').click();
        const dialog = page.getByRole('dialog', { name: 'Add Chatroom', exact: true });
        await dialog.waitFor({ state: 'visible', timeout: 10000 });
        await dialog.getByRole('textbox').first().fill(channel);
        await dialog.getByRole('button', { name: 'Add Chatroom', exact: true }).click();
        const outcome = await waitFor('add outcome', async () => {
          if (!(await dialog.isVisible())) return 'closed';
          if (await dialog.locator('.navbarAddError').count()) return clip(await dialog.locator('.navbarAddError').innerText(), 160);
          return null;
        }, { timeoutMs: 30000, intervalMs: 300 });
        if (outcome !== 'closed') {
          entry.error = outcome;
          await page.keyboard.press('Escape');
          continue;
        }
        await waitFor('room tab', async () => (await page.locator('.chatroomStreamer').count()) > before, { timeoutMs: 10000 });
        entry.added = true;
        added.push(channel);
      } catch (error) {
        entry.error = clip(error.message, 160);
        await page.keyboard.press('Escape').catch(() => {});
      }
    }
    const summary = attempts.map(entry => `${entry.channel}:${entry.added ? 'added' : `FAILED(${entry.error})`}`).join(', ');
    await shot(page, '03-channels-added', { mask: [page.locator('.chatBody')] });

    let found = null;
    if (added.length) {
      const started = Date.now();
      const tabs = page.locator('.chatroomStreamer');
      let lastSwitch = Date.now();
      let tab = 0;
      while (Date.now() - started < chatTimeoutMs) {
        const rows = await page.locator('.chatBody .chatMessageUsername').count();
        if (rows >= MIN_ROWS) { found = { rows, tab, ms: Date.now() - started }; break; }
        const count = await tabs.count();
        if (count > 1 && Date.now() - lastSwitch > 12000) {
          tab = (tab + 1) % count;
          await tabs.nth(tab).click().catch(() => {});
          lastSwitch = Date.now();
        }
        await sleep(1000);
      }
      // The chat body is masked: public chat text must not end up in an artifact.
      await shot(page, '04-chat-rows', { mask: [page.locator('.chatBody')] });
    }
    const live = await page.evaluate(() => {
      try {
        return JSON.parse(localStorage.getItem('chatrooms') || '[]').map(room => `${room.username}:${room.isStreamerLive ? 'live' : 'offline/unknown'}`);
      } catch { return []; }
    }).catch(() => []);
    const status = found ? 'pass' : 'fail';
    item('public-chat', chatTitle, status,
      `${summary}. ${found ? `${found.rows} message rows rendered ${Math.round(found.ms / 1000)} s after the last add (tab ${found.tab + 1} of ${added.length})` : added.length ? `no inbound rows within ${chatTimeoutMs / 1000} s` : 'no channel could be added'}. `
      + `Live flags: ${live.join(', ') || 'unknown'}. Message text is never recorded.`,
      { soft: !strictChat });
  } catch (error) {
    item('public-chat', chatTitle, 'fail', clip(error.message, 300), { soft: !strictChat });
  }

  // 7. Quit, then relaunch the same profile ----------------------------------------------------------------------------
  const exits = [];
  await session.quit();
  exits.push(await awaitExit(session));
  await session.dispose();
  copyLogs();

  if (added.length) {
    try {
      const opened = await open('run2');
      page = opened.page;
      await page.locator('.chatPageContainer').waitFor({ state: 'visible', timeout: 45000 });
      await waitFor('saved room tabs', async () => (await page.locator('.chatroomStreamer').count()) >= added.length, { timeoutMs: 20000 });
      const tabs = await page.locator('.chatroomStreamer').count();
      await shot(page, '05-after-restart', { mask: [page.locator('.chatBody')] });
      item('restart-persistence', 'Rooms added without an account are still open after quitting and relaunching', tabs === added.length ? 'pass' : 'fail', `added ${added.length}, tabs after relaunch ${tabs}`);
      await session.quit();
      exits.push(await awaitExit(session));
    } catch (error) {
      item('restart-persistence', 'Rooms added without an account are still open after quitting and relaunching', 'fail', clip(error.message, 300));
    }
    await session?.dispose().catch(() => {});
    copyLogs();
  } else {
    item('restart-persistence', 'Rooms added without an account are still open after quitting and relaunching', 'untested', 'no channel could be added, so there was nothing to persist');
  }

  const unclean = exits.filter(exit => !exit.clean);
  item('clean-quit', 'App exits by itself with code 0 when asked to quit', unclean.length ? 'fail' : 'pass',
    exits.map(exit => (exit.forced ? `still running after ${exit.ms} ms (killed)` : `code=${exit.code} signal=${exit.signal} after ${exit.ms} ms`)).join('; '),
    session?.kind === 'cdp' ? { soft: true } : {});

  // 8. Logs ------------------------------------------------------------------------------------------------------------
  function copyLogs() {
    try {
      fs.mkdirSync(logsDir, { recursive: true });
      for (const [index, file] of [...new Set([logFile(), ...findFiles(profile, 'main.log')].filter(Boolean))].entries()) {
        fs.writeFileSync(path.join(logsDir, `main-${index}.log`), redact(fs.readFileSync(file, 'utf8')));
      }
    } catch (error) {
      console.log(`[${label}] log copy failed: ${clip(error.message, 120)}`);
    }
  }
  copyLogs();
  const mainLog = path.join(logsDir, 'main-0.log');
  if (fs.existsSync(mainLog)) {
    const lines = fs.readFileSync(mainLog, 'utf8').split('\n');
    const errorLines = [...new Set(lines.filter(line => /\[error\]/i.test(line)).map(line => clip(line.replace(/^\[[^\]]*\]\s*/, ''), 200)))];
    item('app-log', 'Application log (electron-log main.log)', 'info', `${lines.length} lines, ${errorLines.length} distinct error lines${errorLines.length ? `: ${errorLines.slice(0, 6).join(' | ')}` : ''}`);
  } else {
    item('app-log', 'Application log (electron-log main.log)', 'info', 'no main.log found in the profile or the platform log directory');
  }
  fs.rmSync(profile, { recursive: true, force: true });
}

// ---- report ---------------------------------------------------------------------------------------------------------

const NOT_VERIFIED = [
  ['Kick login (OAuth/session) and saved-account state', 'needs a real Kick account; CI has none and must not hold one'],
  ['Sending messages, replies, deletions, moderation', 'never automated; each needs explicit approval for the exact account, room and action'],
  ['Account-specific saved rooms and settings (synced from a signed-in session)', 'needs login; rooms added without an account are covered by restart-persistence'],
  ['Auto-update download and install path', 'the build is the same version as the latest release, so the feed reports no update; no installer swap happens'],
  ['macOS Gatekeeper first launch of a quarantined, unsigned download; Windows SmartScreen prompt', 'interactive OS dialogs; only the signing state is recorded'],
  ['Intel macOS (x64) DMG and Windows on ARM', 'the matrix covers the macos-latest arm64 runner and windows-latest x64 only'],
  ['Native notifications, tray, sound, global shortcuts, multi-monitor and high-DPI behavior', 'not exercised by the smoke'],
  ['Visual correctness beyond "the shell renders"', 'screenshots are attached for review, not asserted'],
];

const ICON = { pass: '✅ pass', fail: '❌ FAIL', soft: '⚠️ soft-fail', info: 'ℹ️ info', untested: '⏭️ untested' };

function readItems(root) {
  const labels = fs.existsSync(root) ? fs.readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort() : [];
  return labels.map(label => {
    const dir = path.join(root, label, 'items');
    const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => name.endsWith('.json')).sort() : [];
    return { label, items: names.map(name => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))) };
  }).filter(group => group.items.length);
}

const resultOf = item => (item.status === 'fail' && item.soft ? 'soft' : item.status);

function report(args) {
  const root = path.resolve(args.root);
  const groups = readItems(root);
  const expected = String(args.expect || '').split(',').map(name => name.trim()).filter(Boolean);
  const missing = expected.filter(label => !groups.some(group => group.label === label));
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
  let electronVersion = 'unknown';
  try { electronVersion = JSON.parse(fs.readFileSync(path.join(REPO, 'node_modules', 'electron', 'package.json'), 'utf8')).version; } catch { /* not installed here */ }
  const env = process.env;
  let osName = `${os.type()} ${os.release()}`;
  if (process.platform === 'darwin') osName = `macOS ${spawnSync('sw_vers', ['-productVersion'], { encoding: 'utf8' }).stdout.trim()} (${os.release()})`;
  if (process.platform === 'win32') osName = `${os.version()} (${os.release()})`;
  const sha = env.GITHUB_SHA || spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).stdout.trim() || 'unknown';
  const meta = {
    sha,
    ref: env.GITHUB_REF_NAME || null,
    event: env.GITHUB_EVENT_NAME || null,
    run: env.GITHUB_SERVER_URL && env.GITHUB_RUN_ID ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : null,
    runnerImage: { os: env.ImageOS || null, version: env.ImageVersion || null, runnerOS: env.RUNNER_OS || null, runnerArch: env.RUNNER_ARCH || null, runnerName: env.RUNNER_NAME || null },
    os: osName, arch: os.arch(), node: process.version,
    app: { name: pkg.name, version: pkg.version, electron: electronVersion },
  };

  const counts = { pass: 0, fail: 0, soft: 0, info: 0, untested: 0 };
  for (const group of groups) for (const entry of group.items) counts[resultOf(entry)]++;
  const hardFailures = counts.fail + missing.length;

  const lines = [
    '# Packaged build smoke',
    '',
    `- **Commit:** \`${meta.sha}\`${meta.ref ? ` (${meta.ref})` : ''}${meta.run ? ` · [run](${meta.run})` : ''}`,
    `- **Runner image:** ${[meta.runnerImage.os, meta.runnerImage.version].filter(Boolean).join(' ') || 'not a hosted runner'} · ${meta.os} · ${meta.arch}`,
    `- **App:** ${meta.app.name} ${meta.app.version} · Electron ${meta.app.electron} · Node ${meta.node}`,
    `- **Result:** ${hardFailures ? '❌ FAILED' : counts.soft ? '⚠️ passed with soft failures' : '✅ passed'} — ${counts.pass} pass, ${counts.fail} fail, ${counts.soft} soft-fail, ${counts.info} info, ${counts.untested} untested`,
    '',
  ];
  if (missing.length) lines.push(`> ❌ No results for: ${missing.join(', ')} (the job stopped before they ran).`, '');
  for (const group of groups) {
    lines.push(`## ${group.label}`, '', '| Item | Result | Detail |', '| --- | --- | --- |');
    for (const entry of group.items) {
      lines.push(`| ${entry.title.replace(/\|/g, '\\|')} | ${ICON[resultOf(entry)]} | ${String(entry.detail).replace(/\|/g, '\\|').replace(/\n/g, '<br>')} |`);
    }
    lines.push('');
  }
  lines.push('## Not verified by this workflow', '', '| Item | Why |', '| --- | --- |');
  for (const [what, why] of NOT_VERIFIED) lines.push(`| ${what} | ${why} |`);
  lines.push('');

  const markdown = lines.join('\n');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'summary.md'), markdown);
  fs.writeFileSync(path.join(root, 'report.json'), JSON.stringify({ meta, counts, missing, groups, notVerified: NOT_VERIFIED.map(([what, why]) => ({ what, why })) }, null, 2));
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
  for (const group of groups) {
    for (const entry of group.items) {
      if (resultOf(entry) === 'soft') console.log(`::warning title=${group.label}: ${entry.id}::${clip(entry.detail, 400).replace(/[\r\n%]/g, ' ')}`);
      if (entry.status === 'fail' && !entry.soft) console.log(`::error title=${group.label}: ${entry.id}::${clip(entry.detail, 400).replace(/[\r\n%]/g, ' ')}`);
    }
  }
  console.log(markdown);
  if (args.enforce && hardFailures) process.exitCode = 1;
}

// ---- entry ----------------------------------------------------------------------------------------------------------

const [command] = process.argv.slice(2);
const args = parseArgs(process.argv.slice(3));
if (command === 'run') {
  if (!args.root || !args.label || !args.exe) throw new Error('run needs --root, --label and --exe');
  try {
    await run(args);
  } catch (error) {
    itemWriter(path.resolve(args.root), String(args.label))('smoke-script', 'Smoke script ran to completion', 'fail', error.stack || error.message);
    process.exitCode = 1;
  }
} else if (command === 'item') {
  if (!args.root || !args.label || !args.id || !args.title || !args.status) throw new Error('item needs --root, --label, --id, --title and --status');
  if (!['pass', 'fail', 'info', 'untested'].includes(args.status)) throw new Error(`unknown status ${args.status}`);
  itemWriter(path.resolve(args.root), String(args.label))(args.id, args.title, args.status, args.detail === true ? '' : args.detail || '', args.soft ? { soft: true } : {});
} else if (command === 'report') {
  if (!args.root) throw new Error('report needs --root');
  report(args);
} else {
  throw new Error('usage: packaged-smoke.mjs run|item|report (see the header of this file)');
}
