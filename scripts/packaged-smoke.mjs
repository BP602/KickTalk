#!/usr/bin/env node
// Smoke test for PACKAGED builds (NSIS-installed exe, portable exe, DMG-installed .app), driven by
// .github/workflows/packaged-smoke.yml. Unlike e2e/ it launches the real installed binary (no test entry, no network
// guards, no seeded config) with a fresh isolated user-data dir, and it talks to Kick's public API and realtime
// transport. No login, no sends.
//
//   node scripts/packaged-smoke.mjs validate --root R --label L
//   node scripts/packaged-smoke.mjs run    --root R --label L --exe PATH [--launcher electron|cdp]
//                                          [--channels a,b,c] [--chat-timeout 120] [--stable-seconds 10] [--strict-chat]
//   node scripts/packaged-smoke.mjs item   --root R --label L --id ID --title T --status pass|fail|info|untested
//                                          [--detail TEXT] [--soft]
//   node scripts/packaged-smoke.mjs report --root R [--expect labelA,labelB] [--enforce]
//
// Inputs: KT_SMOKE_CHANNELS (comma-separated slugs, at most 5), CHAT_TIMEOUT (seconds, 10-180), KT_SMOKE_STRICT_CHAT=1,
// KT_SMOKE_APP_ARGS (extra app flags), KT_SMOKE_LAUNCH_TIMEOUT (seconds, 5-180). `validate` rejects bad values before
// the expensive build; `run` validates again and refuses to launch on bad input.
//
// Results are one JSON file per checklist item under <root>/<label>/items/. `report` merges them into
// <root>/report.json and <root>/summary.md (appended to $GITHUB_STEP_SUMMARY when set) and, with --enforce, exits 1 on
// any hard failure, missing label, or missing check of an expected label (CHECKLISTS). Items flagged soft (update check,
// live public chat) are reported as soft failures and do not fail the job unless --strict-chat / KT_SMOKE_STRICT_CHAT=1
// makes the chat item hard. `untested` is an explicit result; a missing check is a different thing and fails.
//
// Launchers: `electron` uses Playwright's _electron.launch (gives main-process access: version, log path, clean quit).
// `cdp` starts the binary itself with --remote-debugging-port and attaches over CDP; it exists for the Windows portable
// exe, whose launcher stub may not hand its stdio to the extracted app, which _electron.launch needs.
//
// The app runs with KT_SMOKE_UPDATE_CHECK_ONLY=1 (src/main/utils/update.js): the update check still reaches the release
// feed, but nothing downloads or installs over the build under test. Both launches report their app version, which must
// equal package.json.
//
// Public chat is never recorded. Screenshots mask every message-text surface (chat body, pinned messages, overlays); the
// app's raw stdout/stderr is drained and only counted, never written; error details carry names and counts, not text.
//
// Display: Windows and macOS runs use the runner's own session and are refused outside CI (GITHUB_ACTIONS) unless
// KT_SMOKE_ALLOW_DESKTOP=1. A Linux run (local validation only) requires the Xvfb/Gamescope isolation of
// e2e/support/display.mjs, so it can never reach the maintainer's desktop.
//
// Playwright is imported only by `run`, so `item`, `validate` and `report` work when `npm ci` failed.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { REPO, sleep, terminateProcessGroup, waitFor } from './lib/isolated-gui-smoke.mjs';
import { isolatedDisplay } from '../e2e/support/display.mjs';

const DEFAULT_CHANNELS = ['xqc', 'adinross', 'trainwreckstv', 'amouranth', 'kaicenat'];
const MAX_CHANNELS = 5;
const CHANNEL_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const MIN_ROWS = 3;
// One run fits the job: build, then two Windows smokes back to back, then the report. See the step timeouts in the workflow.
const RUN_DEADLINE_MS = 18 * 60 * 1000;
const ENV_DROPPED = /^(ELECTRON_RUN_AS_NODE$|ELECTRON_ENABLE_|NODE_OPTIONS$|OTEL_|MAIN_VITE_|PRELOAD_VITE_|RENDERER_VITE_|VITE_|ELECTRON_RENDERER_URL$|DISPLAY$)/i;
// Every surface that can show message text: the chat rows, the pinned message and the other header overlays, and any row.
const MESSAGE_SURFACES = '.chatBody, .chatOverlays, .pinnedMessage, .chatMessageItem';
// Live rows only: the app marks initial and recovered history `.old` (Message.jsx).
const CHAT_ROWS = '.chatBody .chatMessageItem';
const TAB_DWELL_MS = 3000;

// Expected check IDs per label; `report --expect` fails when one is missing. Keep in step with the items written here,
// in windows.ps1 and in macos.sh.
const SMOKE_CHECKS = ['launch', 'cold-start', 'candidate-version', 'stability', 'signed-out-shell', 'settings-dialog', 'update-check', 'public-chat', 'restart-persistence', 'clean-quit', 'app-log'];
const CHECKLISTS = {
  'windows-build': ['inputs', 'build', 'artifacts', 'signing'],
  'windows-nsis': ['install', 'signing', 'post-install-launch', ...SMOKE_CHECKS, 'uninstall'],
  'windows-portable': SMOKE_CHECKS,
  'macos-build': ['inputs', 'build', 'artifacts', 'dmg-signing'],
  'macos-dmg': ['install', 'codesign', 'gatekeeper', ...SMOKE_CHECKS],
};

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

// Error text for reports: the first line only (Playwright appends call logs that quote page elements) without markup.
const errText = (error, max = 200) => clip(String(error?.message ?? error).split('\n')[0].replace(/<[^>]*>?/g, ''), max);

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

function boundedInt(name, raw, fallback, min, max) {
  const text = raw === undefined || raw === '' ? String(fallback) : raw;
  if (typeof text !== 'string' || !/^\d{1,4}$/.test(text) || Number(text) < min || Number(text) > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}`);
  }
  return Number(text);
}

// Dispatch inputs and flags, validated before anything launches. Throws a message that never echoes the input.
function readConfig(args, env = process.env) {
  const chatTimeout = boundedInt('chat timeout (CHAT_TIMEOUT / --chat-timeout)', args['chat-timeout'] ?? env.CHAT_TIMEOUT, 120, 10, 180);
  const stableSeconds = boundedInt('--stable-seconds', args['stable-seconds'], 10, 1, 60);
  const launchSeconds = boundedInt('KT_SMOKE_LAUNCH_TIMEOUT', env.KT_SMOKE_LAUNCH_TIMEOUT, 90, 5, 180);
  const rawChannels = args.channels ?? env.KT_SMOKE_CHANNELS ?? '';
  if (typeof rawChannels !== 'string') throw new Error('--channels needs a comma-separated list');
  const channels = rawChannels.trim() ? [...new Set(rawChannels.split(',').map(name => name.trim().toLowerCase()).filter(Boolean))] : DEFAULT_CHANNELS;
  if (channels.length > MAX_CHANNELS) throw new Error(`at most ${MAX_CHANNELS} channels are allowed`);
  if (!channels.every(name => CHANNEL_NAME.test(name))) throw new Error('channels must be Kick slugs: letters, digits, "-" or "_", up to 40 characters');
  return {
    channels,
    chatTimeoutMs: chatTimeout * 1000,
    stableMs: stableSeconds * 1000,
    launchTimeoutMs: launchSeconds * 1000,
    strictChat: Boolean(args['strict-chat']) || env.KT_SMOKE_STRICT_CHAT === '1',
    extraArgs: (env.KT_SMOKE_APP_ARGS || '').split(/\s+/).filter(Boolean),
    summary: `chat timeout ${chatTimeout} s, channels ${channels.join(',')}, strict chat ${Boolean(args['strict-chat']) || env.KT_SMOKE_STRICT_CHAT === '1'}`,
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

// Resolves with `promise`'s value, or undefined after `ms`, without leaving a timer behind.
async function within(promise, ms) {
  let timer;
  try {
    return await Promise.race([promise, new Promise(resolve => { timer = setTimeout(resolve, ms); })]);
  } finally {
    clearTimeout(timer);
  }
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
  KT_SMOKE_UPDATE_CHECK_ONLY: '1',
  ...display.appEnv,
});

// The app's stdout and stderr can carry chat objects (failed validation paths print the message), so they are drained to
// keep the pipe from filling and only counted. Nothing from them is written anywhere.
function drainOutput(child) {
  const output = { bytes: 0, lines: 0 };
  for (const stream of [child.stdout, child.stderr]) {
    stream?.on('data', chunk => {
      output.bytes += chunk.length;
      for (const byte of chunk) if (byte === 10) output.lines++;
    });
  }
  return output;
}

const describeOutput = output => `app output not recorded (${output.lines} lines, ${output.bytes} bytes)`;

let playwright;
const loadPlaywright = async () => (playwright ??= await import('@playwright/test'));
let activeSession = null;

// Returns { kind, child, exited, output, windows(), firstWindow(), main(fn, arg) | null, quit(), dispose() }.
// A launch that fails leaves nothing running: the child tree is killed and its streams are released before it rejects.
async function launchSession({ exe, launcher, profile, display, extraArgs, launchTimeoutMs }) {
  const { _electron: electron, chromium } = await loadPlaywright();
  const env = appEnvFor(display);
  const args = [`--user-data-dir=${profile}`, ...display.args, ...extraArgs];

  if (launcher === 'cdp') {
    const port = await freePort();
    const child = spawn(exe, [...args, `--remote-debugging-port=${port}`], {
      env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
    });
    const output = drainOutput(child);
    const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
    const spawnError = new Promise(resolve => child.once('error', resolve));
    const abort = new AbortController();
    const deadline = setTimeout(() => abort.abort(), launchTimeoutMs);
    let browser;
    try {
      const endpoint = (async () => {
        while (!abort.signal.aborted) {
          const ok = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) }).then(response => response.ok, () => false);
          if (ok) return null;
          await sleep(300);
        }
        return `no DevTools endpoint within ${launchTimeoutMs / 1000} s`;
      })();
      const failure = await Promise.race([
        endpoint,
        spawnError.then(error => `could not start: ${errText(error, 120)}`),
        exited.then(result => `exited before the DevTools endpoint came up (code ${result.code}, signal ${result.signal})`),
      ]);
      if (failure) throw new Error(failure);
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 30000 });
    } catch (error) {
      await browser?.close().catch(() => {});
      await killTree(child);
      error.appOutput = describeOutput(output);
      throw error;
    } finally {
      clearTimeout(deadline);
      abort.abort();
    }
    const context = browser.contexts()[0];
    return {
      kind: 'cdp', child, exited, output,
      windows: () => context.pages(),
      firstWindow: () => waitFor('a window', () => context.pages().find(page => page.url().includes('index.html')), { timeoutMs: 60000 }),
      main: null,
      async quit() {
        await within((async () => {
          const session = await browser.newBrowserCDPSession();
          await session.send('Browser.close');
        })().catch(() => {}), 10000);
      },
      async dispose() {
        await within(browser.close().catch(() => {}), 5000);
        await killTree(child);
      },
    };
  }

  const electronApp = await electron.launch({ executablePath: exe, args, env, timeout: launchTimeoutMs });
  const child = electronApp.process();
  const output = drainOutput(child);
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  return {
    kind: 'electron', child, exited, output,
    windows: () => electronApp.windows(),
    firstWindow: () => electronApp.firstWindow({ timeout: 60000 }),
    main: (fn, arg) => electronApp.evaluate(fn, arg),
    async quit() {
      await within(electronApp.evaluate(({ app }) => app.quit()).catch(() => {}), 10000);
    },
    async dispose() {
      await within(electronApp.close().catch(() => {}), 5000);
      await killTree(child);
    },
  };
}

// Waits for the app to leave by itself after quit(); returns { clean, code, signal, ms }.
async function awaitExit(session, timeoutMs = 20000) {
  const started = Date.now();
  const outcome = await within(session.exited, timeoutMs);
  if (!outcome) return { clean: false, forced: true, ms: Date.now() - started };
  return { clean: outcome.code === 0, forced: false, code: outcome.code, signal: outcome.signal, ms: Date.now() - started };
}

// ---- page probes ----------------------------------------------------------------------------------------------------

const appVersionOf = page => page.evaluate(async () => (await window.app.getAppInfo())?.appVersion ?? null).catch(() => null);
const tabNames = async page => (await page.locator('.chatroomStreamer .tabName').allInnerTexts()).map(name => name.trim());

// Each room tab's realtime status (the tab's screen-reader text, e.g. "Kick chat: Connection failed. <reason>"). Room names and
// fixed status strings only; message text never leaves the page.
const readConnections = page => page.evaluate(() => [...document.querySelectorAll('.chatroomStreamer')].map(tab => ({
  name: (tab.querySelector('.tabName')?.textContent ?? '').trim(),
  status: (tab.querySelector('.kickConnectionText')?.textContent ?? '').trim().slice(0, 120),
}))).catch(() => []);

// Ids and counts only; message text never leaves the page.
const readRows = (page, selector) => page.evaluate(selectorText => {
  const rows = [...document.querySelectorAll(selectorText)].filter(row => row.querySelector('.chatMessageUsername'));
  const isHistory = row => row.classList.contains('old');
  return {
    live: rows.filter(row => !isHistory(row)).map(row => row.getAttribute('data-message-id')).filter(Boolean),
    history: rows.filter(isHistory).length,
  };
}, selector);

// Subscribes before invoking the check, so the terminal event it requires belongs to this check, and then watches for
// any download activity. Event names and the available version only.
function checkForUpdate(page, { timeoutMs, settleMs }) {
  return page.evaluate(async ({ timeout, settle }) => {
    const events = [];
    let version;
    let error;
    let finish;
    const terminal = new Promise(resolve => { finish = resolve; });
    const off = window.app.update.onUpdate(update => {
      events.push(update?.event);
      if (update?.event === 'available' || update?.event === 'not-available') { version = update.version; finish(update.event); }
      if (update?.event === 'error') { error = String(update.error ?? '').split('\n')[0].slice(0, 160); finish('error'); }
    });
    try {
      const ipc = await window.app.update.checkForUpdates();
      const outcome = await Promise.race([terminal, new Promise(resolve => setTimeout(() => resolve('none'), timeout))]);
      await new Promise(resolve => setTimeout(resolve, settle));
      return { ipc: { success: ipc?.success === true, error: ipc?.error ? String(ipc.error).slice(0, 160) : undefined }, outcome, version, error, events };
    } finally {
      off?.();
    }
  }, { timeout: timeoutMs, settle: settleMs });
}

// ---- the smoke run --------------------------------------------------------------------------------------------------

async function run(args) {
  const root = path.resolve(args.root);
  const label = String(args.label);
  const exe = path.resolve(args.exe);
  const launcher = args.launcher === 'cdp' ? 'cdp' : 'electron';
  const shots = path.join(root, label, 'screenshots');
  const logsDir = path.join(root, label, 'logs');
  const item = itemWriter(root, label);

  let config;
  try {
    config = readConfig(args);
  } catch (error) {
    item('inputs', 'Smoke inputs are valid', 'fail', error.message);
    process.exitCode = 1;
    return;
  }
  const { channels, chatTimeoutMs, stableMs, launchTimeoutMs, strictChat, extraArgs } = config;
  fs.mkdirSync(shots, { recursive: true });
  const display = displayFor();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'kt-packaged-smoke-'));
  const expectedVersion = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).version;

  // Every capture goes through here: message-text surfaces are masked unconditionally, also after rooms open and after
  // the relaunch. A capture that cannot be masked is skipped, never taken unmasked.
  const shot = async (page, name) => {
    try {
      await page.screenshot({ path: path.join(shots, `${name}.png`), mask: [page.locator(MESSAGE_SURFACES)] });
    } catch (error) {
      console.log(`[${label}] screenshot ${name} failed: ${errText(error, 120)}`);
    }
  };

  if (!fs.existsSync(exe)) {
    item('launch', 'Binary launches and opens a window', 'fail', `executable not found: ${exe}`);
    return;
  }

  const errors = { pageerror: 0, consoleError: 0, crash: 0, names: {} };
  const watch = page => {
    page.on('pageerror', error => { errors.pageerror++; const name = String(error?.name || 'Error').slice(0, 40); errors.names[name] = (errors.names[name] || 0) + 1; });
    page.on('console', message => { if (message.type() === 'error') errors.consoleError++; });
    page.on('crash', () => { errors.crash++; });
  };

  let session;
  const versions = [];
  const open = async () => {
    const started = Date.now();
    session = null;
    session = await launchSession({ exe, launcher, profile, display, extraArgs, launchTimeoutMs });
    activeSession = session;
    const page = await session.firstWindow();
    watch(page);
    return { page, ms: Date.now() - started };
  };
  const recordVersion = async (tag, page) => versions.push({ tag, version: await appVersionOf(page) });

  // 1. Launch and cold start ------------------------------------------------------------------------------------------
  let page;
  let mainInfo = null;
  try {
    const opened = await open();
    page = opened.page;
    item('launch', 'Binary launches and opens a window', 'pass',
      `${path.basename(exe)} (${fs.statSync(exe).size} bytes) via ${session.kind} launcher, first window after ${opened.ms} ms`);
  } catch (error) {
    item('launch', 'Binary launches and opens a window', 'fail', `${errText(error, 400)} | ${session ? describeOutput(session.output) : error.appOutput ?? 'no app output'}`);
    await session?.dispose().catch(() => {});
    return;
  }

  try {
    await page.locator('.chatPageContainer').waitFor({ state: 'visible', timeout: 45000 });
    await shot(page, '01-cold-start');
    await recordVersion('launch 1', page);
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
    item('cold-start', 'Cold start renders the chat shell on a fresh profile', 'fail', `${errText(error, 300)} | ${describeOutput(session.output)}`);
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
    const errorNames = Object.entries(errors.names).map(([name, count]) => `${name}×${count}`).join(', ');
    item('stability', `App stays up for ${stableMs / 1000} s after start`, failed ? 'fail' : 'pass',
      failed
        ? `exited=${JSON.stringify(exitedEarly)} rendererCrashes=${errors.crash} windowClosed=${page.isClosed()}`
        : `no exit or renderer crash; page errors=${errors.pageerror}${errorNames ? ` (${errorNames})` : ''}, console errors=${errors.consoleError}`);
  }

  // 3. Signed-out shell ------------------------------------------------------------------------------------------------
  try {
    await page.locator('.titleBarSignInBtn').waitFor({ state: 'visible', timeout: 15000 });
    await page.locator('.titleBarSettingsBtn').waitFor({ state: 'visible', timeout: 15000 });
    const rooms = await page.locator('.chatroomStreamer').count();
    item('signed-out-shell', 'Signed-out shell: sign-in and settings controls, no saved rooms on a fresh profile', rooms === 0 ? 'pass' : 'fail', `saved room tabs: ${rooms}`);
  } catch (error) {
    item('signed-out-shell', 'Signed-out shell: sign-in and settings controls, no saved rooms on a fresh profile', 'fail', errText(error, 300));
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
    item('settings-dialog', 'Settings dialog opens and closes', 'fail', errText(error, 300));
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
  const updaterLog = () => {
    const file = logFile();
    return file ? fs.readFileSync(file, 'utf8') : null;
  };
  const updateTitle = 'Update check reaches the release feed and returns a result (check-only, nothing downloads)';
  try {
    const result = await checkForUpdate(page, { timeoutMs: 60000, settleMs: 3000 });
    const log = updaterLog();
    const downloaded = result.events.some(name => ['downloading', 'ready', 'download-failed'].includes(name))
      || /Download progress|Update downloaded/.test(log ?? '');
    const terminal = result.outcome === 'available' || result.outcome === 'not-available';
    const ok = result.ipc.success && terminal && !downloaded;
    item('update-check', updateTitle, ok ? 'pass' : 'fail',
      `IPC result: ${JSON.stringify(result.ipc)}; terminal event: ${result.outcome}${result.version ? ` (feed version ${result.version}, candidate ${expectedVersion})` : ''}${result.error ? `; error: ${result.error}` : ''}; events: ${result.events.join(',') || 'none'}; `
      + (downloaded ? 'a download started, which check-only mode must prevent' : 'no download activity')
      + (log === null ? '; no main.log found' : ''),
      // A feed that cannot be reached stays soft; a download in check-only mode is a broken guard and is hard.
      downloaded ? {} : { soft: true });
  } catch (error) {
    item('update-check', updateTitle, 'fail', errText(error, 300), { soft: true });
  }

  // 6. Public chat -----------------------------------------------------------------------------------------------------
  const added = [];
  const chatTitle = 'Unauthenticated public Kick chat: channels add, live (not history) rows render';
  try {
    const attempts = [];
    for (const channel of channels) {
      const entry = { channel, added: false };
      attempts.push(entry);
      try {
        const before = await tabNames(page);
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
        await waitFor('room tab', async () => (await page.locator('.chatroomStreamer').count()) > before.length, { timeoutMs: 10000 });
        const rest = await tabNames(page);
        for (const name of before) { const at = rest.indexOf(name); if (at >= 0) rest.splice(at, 1); }
        entry.added = true;
        entry.name = rest.length === 1 && rest[0] ? rest[0] : null;
        added.push({ channel, name: entry.name });
      } catch (error) {
        entry.error = errText(error, 160);
        await page.keyboard.press('Escape').catch(() => {});
      }
    }
    const summary = attempts.map(entry => `${entry.channel}:${entry.added ? 'added' : `FAILED(${entry.error})`}`).join(', ');
    await shot(page, '03-channels-added');

    let found = null;
    const liveIds = new Set();
    let historyRows = 0;
    let connectedMs = null;
    let connections = [];
    if (added.length) {
      // Only the open tab renders rows, and the last room added is the open one (usually offline). Visit the tabs in
      // order starting with the first, dwelling TAB_DWELL_MS on each, so a live room is on screen within seconds instead
      // of after a slow sweep that would be mistaken for a realtime delay.
      const started = Date.now();
      const tabs = page.locator('.chatroomStreamer');
      let lastSwitch = 0;
      let tab = -1;
      while (Date.now() - started < chatTimeoutMs) {
        const count = await tabs.count();
        if (count > 0 && Date.now() - lastSwitch >= TAB_DWELL_MS) {
          tab = (tab + 1) % count;
          await tabs.nth(tab).click().catch(() => {});
          lastSwitch = Date.now();
        }
        connections = await readConnections(page);
        if (connectedMs === null && connections.some(room => /: Connected\b/.test(room.status))) connectedMs = Date.now() - started;
        const rows = await readRows(page, CHAT_ROWS).catch(() => ({ live: [], history: 0 }));
        for (const id of rows.live) liveIds.add(id);
        historyRows = Math.max(historyRows, rows.history);
        if (liveIds.size >= MIN_ROWS) { found = { rows: liveIds.size, tab, ms: Date.now() - started }; break; }
        await sleep(500);
      }
      await shot(page, '04-chat-rows');
    }
    const realtime = connections.length
      ? `Realtime: ${connectedMs === null ? 'no room reported Connected' : `first room Connected after ${(connectedMs / 1000).toFixed(1)} s`}; ${connections.map(room => `${room.name || '?'} [${room.status.replace(/^Kick chat: /, '') || 'no status'}]`).join(', ')}. `
      : '';
    const live = await page.evaluate(() => {
      try {
        return JSON.parse(localStorage.getItem('chatrooms') || '[]').map(room => `${room.username}:${room.isStreamerLive ? 'live' : 'offline/unknown'}`);
      } catch { return []; }
    }).catch(() => []);
    item('public-chat', chatTitle, found ? 'pass' : 'fail',
      `${summary}. ${found
        ? `${found.rows} distinct live message rows rendered ${(found.ms / 1000).toFixed(1)} s after the last add (tab ${found.tab + 1} of ${added.length})`
        : added.length ? `${liveIds.size} live rows (${MIN_ROWS} needed) within ${chatTimeoutMs / 1000} s; up to ${historyRows} history rows were shown and do not count` : 'no channel could be added'}. `
      + realtime
      + `Live flags: ${live.join(', ') || 'unknown'}. Message text is never recorded.`,
      { soft: !strictChat });
  } catch (error) {
    item('public-chat', chatTitle, 'fail', errText(error, 300), { soft: !strictChat });
  }

  // 7. Quit, then relaunch the same profile ----------------------------------------------------------------------------
  const exits = [];
  const restartTitle = 'The same rooms added without an account are still open after quitting and relaunching';
  await session.quit();
  exits.push(await awaitExit(session));
  await session.dispose();
  copyLogs();

  if (added.length) {
    try {
      const opened = await open();
      page = opened.page;
      await page.locator('.chatPageContainer').waitFor({ state: 'visible', timeout: 45000 });
      await recordVersion('launch 2', page);
      const expected = added.map(room => room.name).sort();
      let names = [];
      const same = () => names.length === expected.length && names.every((name, index) => name === expected[index]);
      await waitFor('saved room tabs', async () => { names = (await tabNames(page)).sort(); return same(); }, { timeoutMs: 20000 }).catch(() => {});
      await shot(page, '05-after-restart');
      const known = expected.every(Boolean);
      item('restart-persistence', restartTitle, known && same() ? 'pass' : 'fail',
        known
          ? `added ${expected.join(', ')}; after relaunch ${names.join(', ') || 'no tabs'}`
          : `a room's tab name could not be read when it was added, so identity cannot be compared; after relaunch ${names.join(', ') || 'no tabs'}`);
      await session.quit();
      exits.push(await awaitExit(session));
    } catch (error) {
      item('restart-persistence', restartTitle, 'fail', errText(error, 300));
    }
    await session?.dispose().catch(() => {});
    copyLogs();
  } else {
    item('restart-persistence', restartTitle, 'untested', 'no channel could be added, so there was nothing to persist');
  }

  const sameVersion = versions.length > 0 && versions.every(entry => entry.version === expectedVersion);
  item('candidate-version', 'Every launch runs the candidate build (package.json version), not an auto-updated one', sameVersion ? 'pass' : 'fail',
    `expected ${expectedVersion}; ${versions.map(entry => `${entry.tag}: ${entry.version ?? 'unreadable'}`).join('; ') || 'no version read'}${versions.length < 2 ? '; no relaunch was performed' : ''}`);

  const unclean = exits.filter(exit => !exit.clean);
  item('clean-quit', 'App exits by itself with code 0 when asked to quit', unclean.length ? 'fail' : 'pass',
    exits.map(exit => (exit.forced ? `still running after ${exit.ms} ms (killed)` : `code=${exit.code} signal=${exit.signal} after ${exit.ms} ms`)).join('; '),
    session?.kind === 'cdp' ? { soft: true } : {});

  // 8. Logs ------------------------------------------------------------------------------------------------------------
  // Only electron-log's main.log is exported (the updater's own log); the app's stdout and stderr never are.
  function copyLogs() {
    try {
      fs.mkdirSync(logsDir, { recursive: true });
      for (const [index, file] of [...new Set([logFile(), ...findFiles(profile, 'main.log')].filter(Boolean))].entries()) {
        fs.writeFileSync(path.join(logsDir, `main-${index}.log`), redact(fs.readFileSync(file, 'utf8')));
      }
    } catch (error) {
      console.log(`[${label}] log copy failed: ${errText(error, 120)}`);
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
  ['Auto-update download and install path', 'the smoke runs the app in check-only mode (KT_SMOKE_UPDATE_CHECK_ONLY) so a newer release can never replace the build under test; only the feed check is exercised'],
  ['macOS Gatekeeper first launch of a quarantined, unsigned download; Windows SmartScreen prompt', 'interactive OS dialogs; only the signing state is recorded'],
  ['Windows on ARM and macOS runners other than macos-latest (arm64) and macos-15-intel (x64)', 'the matrix covers windows-latest x64 and those two macOS runners only'],
  ['Native notifications, tray, sound, global shortcuts, multi-monitor and high-DPI behavior', 'not exercised by the smoke'],
  ['Visual correctness beyond "the shell renders"', 'screenshots are attached for review, not asserted; message surfaces are masked'],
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

// Labels with no results at all, and per present label the expected check IDs that never reported. Neither is an
// explicit `untested`: those were recorded, these never ran.
function findMissing(groups, expected) {
  const missingLabels = expected.filter(label => !groups.some(group => group.label === label));
  const missingChecks = [];
  for (const label of expected) {
    const group = groups.find(entry => entry.label === label);
    const wanted = CHECKLISTS[label];
    if (!group || !wanted) continue;
    const ids = wanted.filter(id => !group.items.some(entry => entry.id === id));
    if (ids.length) missingChecks.push({ label, ids });
  }
  return { missingLabels, missingChecks };
}

function report(args) {
  const root = path.resolve(args.root);
  const groups = readItems(root);
  const expected = String(args.expect || '').split(',').map(name => name.trim()).filter(Boolean);
  const { missingLabels, missingChecks } = findMissing(groups, expected);
  const missingCount = missingLabels.length + missingChecks.reduce((total, entry) => total + entry.ids.length, 0);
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
  const hardFailures = counts.fail + missingCount;

  const lines = [
    '# Packaged build smoke',
    '',
    `- **Commit:** \`${meta.sha}\`${meta.ref ? ` (${meta.ref})` : ''}${meta.run ? ` · [run](${meta.run})` : ''}`,
    `- **Runner image:** ${[meta.runnerImage.os, meta.runnerImage.version].filter(Boolean).join(' ') || 'not a hosted runner'} · ${meta.os} · ${meta.arch}`,
    `- **App:** ${meta.app.name} ${meta.app.version} · Electron ${meta.app.electron} · Node ${meta.node}`,
    `- **Result:** ${hardFailures ? '❌ FAILED' : counts.soft ? '⚠️ passed with soft failures' : '✅ passed'} — ${counts.pass} pass, ${counts.fail} fail, ${counts.soft} soft-fail, ${counts.info} info, ${counts.untested} untested, ${missingCount} missing`,
    '',
  ];
  if (missingLabels.length) lines.push(`> ❌ No results for: ${missingLabels.join(', ')} (the job stopped before they ran).`, '');
  for (const entry of missingChecks) lines.push(`> ❌ Missing checks for ${entry.label}: ${entry.ids.join(', ')} (never reported; not the same as untested).`, '');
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
  fs.writeFileSync(path.join(root, 'report.json'), JSON.stringify({ meta, counts, missing: missingLabels, missingChecks, groups, notVerified: NOT_VERIFIED.map(([what, why]) => ({ what, why })) }, null, 2));
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
  for (const group of groups) {
    for (const entry of group.items) {
      if (resultOf(entry) === 'soft') console.log(`::warning title=${group.label}: ${entry.id}::${clip(entry.detail, 400).replace(/[\r\n%]/g, ' ')}`);
      if (entry.status === 'fail' && !entry.soft) console.log(`::error title=${group.label}: ${entry.id}::${clip(entry.detail, 400).replace(/[\r\n%]/g, ' ')}`);
    }
  }
  for (const label of missingLabels) console.log(`::error title=${label}::no results; the job stopped before this label ran`);
  for (const entry of missingChecks) console.log(`::error title=${entry.label}::missing checks: ${entry.ids.join(', ')}`);
  console.log(markdown);
  if (args.enforce && hardFailures) process.exitCode = 1;
}

// ---- entry ----------------------------------------------------------------------------------------------------------

const [command] = process.argv.slice(2);
const args = parseArgs(process.argv.slice(3));
if (command === 'run') {
  if (!args.root || !args.label || !args.exe) throw new Error('run needs --root, --label and --exe');
  const root = path.resolve(args.root);
  const label = String(args.label);
  let timer;
  const deadline = new Promise(resolve => { timer = setTimeout(() => resolve('deadline'), RUN_DEADLINE_MS); });
  try {
    if (await Promise.race([run(args).then(() => 'done'), deadline]) === 'deadline') {
      itemWriter(root, label)('smoke-script', 'Smoke script ran to completion', 'fail', `still running after ${RUN_DEADLINE_MS / 60000} minutes; the app was stopped`);
      process.exitCode = 1;
    }
  } catch (error) {
    itemWriter(root, label)('smoke-script', 'Smoke script ran to completion', 'fail', errText(error, 600));
    process.exitCode = 1;
  }
  clearTimeout(timer);
  await within(activeSession?.dispose().catch(() => {}), 15000);
  // Backstop: Playwright connections and a child that ignored its kill must not keep Node alive and block the report step.
  process.exit(process.exitCode ?? 0);
} else if (command === 'validate') {
  if (!args.root || !args.label) throw new Error('validate needs --root and --label');
  const item = itemWriter(path.resolve(args.root), String(args.label));
  try {
    item('inputs', 'Dispatch inputs are valid', 'pass', readConfig(args).summary);
  } catch (error) {
    item('inputs', 'Dispatch inputs are valid', 'fail', error.message);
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
  throw new Error('usage: packaged-smoke.mjs run|validate|item|report (see the header of this file)');
}
