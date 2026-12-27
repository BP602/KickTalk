// Shared plumbing for GUI smoke drivers that run the built app under headless Gamescope.
// Drivers start Electron only through spawnIsolatedElectron() or runIsolatedGui(). Both refuse to run unless the
// session is the isolated Gamescope compositor, so a window cannot open on the maintainer's desktop.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const ELECTRON = "(process.mainModule ? process.mainModule.require('electron') : require('electron'))";

const ISOLATION = 'headless-gamescope';
// Never inherited by the app: build/OTEL config, proxies, and DISPLAY so Electron cannot fall back to X11.
const DROPPED_ENV = /^(OTEL_|MAIN_VITE_|VITE_|NODE_OPTIONS$|ELECTRON_RENDERER_URL$|(HTTPS?|ALL|NO)_PROXY$|DISPLAY$)/i;

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function assertIsolatedDisplay(env = process.env) {
  if (env.KT_SMOKE_DISPLAY_ISOLATION !== ISOLATION) {
    throw new Error(`GUI smoke refused: set KT_SMOKE_DISPLAY_ISOLATION=${ISOLATION} inside the headless Gamescope command (README, "GUI smoke tests").`);
  }
  if (!/^gamescope-/.test(env.WAYLAND_DISPLAY || '')) {
    throw new Error('GUI smoke refused: WAYLAND_DISPLAY must be a gamescope-* socket; refusing the maintainer desktop display.');
  }
}

// The isolated display a GUI run uses; anything else is refused.
//   - Gamescope (default): the app gets only the gamescope-* Wayland socket.
//   - Xvfb: the app gets only the DISPLAY of the Xvfb started for this run by scripts/e2e-isolated.mjs --xvfb or
//     scripts/xvfb-smoke.mjs. Those remove the inherited DISPLAY and WAYLAND_DISPLAY and pass the Xvfb display as
//     KT_E2E_XVFB_DISPLAY and its pid as KT_XVFB_PID. A display name alone proves nothing (it could name the desktop's
//     X server), so the pid must hold that display's listening socket, be an Xvfb, and be a child of one of this
//     process's ancestors, which is the runner. Xvfb needs no GPU device nodes, so the app also runs with --disable-gpu.
export const XVFB_ISOLATION = 'headless-xvfb';

const parentPid = (pid, read) => {
  const stat = read(`/proc/${pid}/stat`).toString();
  return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
};

const procSystem = {
  read: file => readFileSync(file),
  readdir: dir => readdirSync(dir),
  readlink: file => readlinkSync(file),
  selfPid: process.pid,
};

// Throws unless `env` names an Xvfb that the isolated runner started for this process tree. `system` is injectable.
export function verifyRunnerXvfb(env = process.env, system = {}) {
  const { read, readdir, readlink, selfPid } = { ...procSystem, ...system };
  const display = /^:(\d+)$/.exec(env.KT_E2E_XVFB_DISPLAY || '')?.[1];
  const pid = /^\d+$/.test(env.KT_XVFB_PID || '') ? Number(env.KT_XVFB_PID) : 0;
  if (!display || pid <= 1) {
    throw new Error('GUI smoke refused: KT_E2E_XVFB_DISPLAY and KT_XVFB_PID must name the Xvfb started by scripts/xvfb-smoke.mjs or npm run test:e2e -- --xvfb.');
  }
  const refuse = why => { throw new Error(`GUI smoke refused: display :${display} is not an Xvfb started by the isolated runner (${why}).`); };
  const attempt = (what, probe) => {
    try { return probe(); } catch { return refuse(`cannot verify ${what}`); }
  };
  // The display's listening socket must be held open by the named pid.
  const socketPath = `/tmp/.X11-unix/X${display}`;
  const inodes = new Set(attempt('the socket table', () => read('/proc/net/unix').toString().split('\n'))
    .map(line => line.trim().split(/\s+/))
    .filter(columns => columns.length >= 8 && columns[7].replace(/^@/, '') === socketPath)
    .map(columns => columns[6]));
  const held = attempt('its open sockets', () => readdir(`/proc/${pid}/fd`)
    .map(fd => { try { return readlink(`/proc/${pid}/fd/${fd}`); } catch { return ''; } }));
  if (!held.some(target => /^socket:\[(\d+)\]$/.test(target) && inodes.has(/\d+/.exec(target)[0]))) {
    refuse('that process does not hold its socket');
  }
  // The kernel's resolved executable, not argv[0]: a symlink with another name (KT_XVFB) still runs the Xvfb binary.
  const executable = attempt('its executable', () => readlink(`/proc/${pid}/exe`));
  const argv = attempt('its process', () => read(`/proc/${pid}/cmdline`).toString().split('\0'));
  if (!/^Xvfb/.test(path.basename(executable)) || !argv.includes('-displayfd') || argv[argv.indexOf('-nolisten') + 1] !== 'tcp') {
    refuse('process is not a runner-style Xvfb');
  }
  const runner = attempt('its parent', () => parentPid(pid, read));
  const ancestors = new Set();
  let at = attempt('this process', () => parentPid(selfPid, read));
  while (at > 1 && !ancestors.has(at)) {
    ancestors.add(at);
    const next = at;
    at = attempt('an ancestor', () => parentPid(next, read));
  }
  if (!ancestors.has(runner)) refuse('its parent is not an ancestor of this process');
}

export function isolatedDisplay(env = process.env, options) {
  if (env.KT_SMOKE_DISPLAY_ISOLATION !== XVFB_ISOLATION) {
    assertIsolatedDisplay(env);
    return { kind: 'gamescope', appEnv: {}, args: ['--ozone-platform=wayland'] };
  }
  if (env.DISPLAY || env.WAYLAND_DISPLAY) {
    throw new Error('GUI smoke refused: DISPLAY and WAYLAND_DISPLAY must be unset in Xvfb mode; run it through scripts/xvfb-smoke.mjs or npm run test:e2e -- --xvfb.');
  }
  verifyRunnerXvfb(env, options);
  return { kind: 'xvfb', appEnv: { DISPLAY: env.KT_E2E_XVFB_DISPLAY }, args: ['--ozone-platform=x11', '--disable-gpu'] };
}

// Starts a private Xvfb that listens on no TCP port. Resolves once it has written its display number to fd 3, which
// it does only after it accepts connections. `env` must not carry DISPLAY or WAYLAND_DISPLAY. With `detached` it runs
// in its own process group, so a Ctrl-C aimed at the run does not take the display down before the app has been
// stopped; the caller then owns stopping it. Aborting `signal` stops the server and rejects.
export function startXvfb({ executable = process.env.KT_XVFB || 'Xvfb', env, signal, detached = false }) {
  return new Promise((resolve, reject) => {
    const server = spawn(executable, ['-displayfd', '3', '-screen', '0', '1280x900x24', '-nolisten', 'tcp', '-extension', 'GLX'], {
      env,
      detached,
      stdio: ['ignore', 'ignore', 'inherit', 'pipe'],
    });
    let written = '';
    const aborted = () => { server.kill('SIGTERM'); reject(signal.reason ?? new Error('Xvfb start aborted')); };
    if (signal?.aborted) aborted();
    else signal?.addEventListener('abort', aborted, { once: true });
    server.once('error', error => reject(error.code === 'ENOENT'
      ? new Error(`${executable} not found: install Xvfb (Fedora: xorg-x11-server-Xvfb) or set KT_XVFB to its path`)
      : error));
    server.once('exit', (code, signalName) => reject(new Error(`Xvfb exited before reporting a display (code=${code} signal=${signalName})`)));
    server.stdio[3].on('data', chunk => {
      written += chunk;
      if (written.includes('\n')) {
        signal?.removeEventListener('abort', aborted);
        resolve({ server, display: `:${written.trim()}`, pid: server.pid });
      }
    });
  });
}

export async function stopXvfb(server) {
  if (server.exitCode !== null || server.signalCode !== null) return;
  const exited = once(server, 'exit');
  server.kill('SIGTERM');
  await exited;
}

// Debug ports come from the caller's defaults unless KT_SMOKE_PAGE_PORT / KT_SMOKE_INSPECT_PORT override them.
export function debugPorts({ page, inspect }) {
  return {
    page: Number(process.env.KT_SMOKE_PAGE_PORT || page),
    inspect: Number(process.env.KT_SMOKE_INSPECT_PORT || inspect),
  };
}

export async function waitFor(what, probe, { timeoutMs = 15000, intervalMs = 250 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const value = await probe();
      if (value) return value;
    } catch { /* transient: context destroyed during reload, target not up yet */ }
    if (Date.now() >= deadline) throw new Error(`Timed out after ${timeoutMs}ms waiting for ${what}`);
    await sleep(intervalMs);
  }
}

// Connects to the first debugger target on `port` matching `pick`, retrying until it appears.
export async function connectDebugger(port, pick = () => true, timeoutMs = 30000) {
  const target = await waitFor(`debugger target on ${port}`, async () => {
    const list = await fetch(`http://127.0.0.1:${port}/json/list`).then(response => response.json());
    return list.find(item => item.webSocketDebuggerUrl && pick(item));
  }, { timeoutMs });
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let nextId = 0;
  const pending = new Map();
  ws.onmessage = event => {
    const message = JSON.parse(event.data);
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.error) request.reject(new Error(message.error.message));
    else request.resolve(message.result);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, 20000);
    pending.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify({ id, method, params }));
  });
  return {
    send,
    async evaluate(expression) {
      const result = await send('Runtime.evaluate', {
        expression, awaitPromise: true, returnByValue: true, includeCommandLineAPI: true,
      });
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description?.split('\n')[0] || result.exceptionDetails.text);
      }
      return result.result.value;
    },
    close() { ws.close(); },
  };
}

export async function captureScreenshot(page, file) {
  const result = await page.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(file, Buffer.from(result.data, 'base64'));
  return file;
}

// Exposes the renderer's chat store as window.__fixtureStore by importing the ChatProvider chunk from the build.
export async function exposeChatStore(page, build) {
  const assets = path.join(build, 'renderer/assets');
  const chatMap = readdirSync(assets).find(file => file.endsWith('.js.map')
    && JSON.parse(readFileSync(path.join(assets, file))).sources.some(source => source.endsWith('/providers/ChatProvider.jsx')));
  if (!chatMap) throw new Error('ChatProvider source map missing; run npx electron-vite build first');
  const moduleURL = `file://${path.join(assets, chatMap.slice(0, -4))}`;
  await page.evaluate(`(async()=>{const mod=await import(${JSON.stringify(moduleURL)});const store=Object.values(mod).find(v=>typeof v?.getState==='function'&&v.getState().handleKickMessage);if(!store)throw Error('chat store export missing');window.__fixtureStore=store;return true;})()`);
}

export function startMediaServer(port, handler) {
  const server = http.createServer(handler);
  return new Promise(resolve => server.listen(port, '127.0.0.1', () => resolve(server)));
}

export function spawnIsolatedElectron({
  root, cwd = root, executable = path.join(root, 'node_modules', 'electron', 'dist', 'electron'),
  args, env = {}, logPath, append = false,
}) {
  const display = isolatedDisplay();
  const childEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !DROPPED_ENV.test(key)));
  Object.assign(childEnv, display.appEnv, env);
  // Detached so the app owns a process group; teardown signals only that group.
  const child = spawn(executable, args, { cwd, env: childEnv, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const log = createWriteStream(logPath, { flags: append ? 'a' : 'w' });
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  child.log = log;
  child.exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  return child;
}

const groupAlive = pid => {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

// Signals only the app's own process group (main, zygote, GPU and utility processes), TERM first then KILL.
export async function terminateProcessGroup(child, { graceMs = 4000 } = {}) {
  const signals = [];
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    if (!child?.pid || !groupAlive(child.pid)) break;
    try { process.kill(-child.pid, signal); } catch { break; }
    signals.push(signal);
    const deadline = Date.now() + graceMs;
    while (groupAlive(child.pid) && Date.now() < deadline) await sleep(100);
  }
  return { signals, groupGone: !child?.pid || !groupAlive(child.pid) };
}

export function portOpen(port, host = '127.0.0.1') {
  return new Promise(resolve => {
    const socket = net.connect({ host, port, timeout: 1000 });
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('timeout', () => { socket.destroy(); resolve(false); });
    socket.once('error', () => resolve(false));
  });
}

async function stopIsolatedApp({ child, main, ports, report }) {
  const teardown = { quitRequested: false, forced: false };
  if (main) {
    try {
      await main.evaluate(`${ELECTRON}.app.quit()`);
      teardown.quitRequested = true;
    } catch (error) {
      teardown.quitError = error.message;
    }
    // Node holds the process open at exit while a debugger is attached, so this client must close before the exit wait.
    main.close();
  }
  if (child) {
    teardown.exit = await Promise.race([child.exited, sleep(5000).then(() => null)]);
    Object.assign(teardown, await terminateProcessGroup(child));
    // Forced means the app itself did not exit on its own; helper processes still winding down are not a failed quit.
    teardown.forced = teardown.exit === null || teardown.exit.signal !== null;
  }
  await sleep(500);
  teardown.debugPortsOpen = { page: await portOpen(ports.page), inspect: await portOpen(ports.inspect) };
  report.teardown = teardown;
  const open = Object.entries(teardown.debugPortsOpen).filter(([, isOpen]) => isOpen).map(([name]) => name);
  const failures = [];
  if (teardown.quitError) failures.push(`app.quit() was not acknowledged (${teardown.quitError})`);
  if (teardown.forced) {
    failures.push(teardown.exit
      ? `app exited by ${teardown.exit.signal} instead of quitting`
      : `app did not exit after app.quit() and was stopped by ${teardown.signals.join(' then ')}`);
  }
  if (open.length || teardown.groupGone === false) {
    failures.push(`teardown left debug ports open (${open.join(',') || 'none'}) or app process group alive (groupGone=${teardown.groupGone})`);
  }
  if (failures.length) {
    report.ok = false;
    report.error ??= failures.join('; ');
    process.exitCode = 1;
  }
}

// Runs one isolated app session: guard, optional media fixture server, Electron launch, page + main debugger
// connections, the driver body, then teardown that kills only this app's process group and verifies debug ports.
// The driver's body receives { main, page, child, dir, report, media } and records its results in report.
export async function runIsolatedGui({ root, label, ports, config, electronArgs = [], media, body }) {
  const display = isolatedDisplay();
  const entry = path.join(root, 'out', 'main', 'index.js');
  if (!existsSync(entry)) throw new Error('out/main/index.js is missing; run npx electron-vite build first');
  const dir = path.join(root, '.scratch', 'acceptance', label);
  const profile = path.join(dir, 'profile');
  mkdirSync(profile, { recursive: true });
  writeFileSync(path.join(profile, 'config.json'), JSON.stringify(config));
  const report = { label, ports, startedAt: Date.now() };
  const mediaServer = media ? await startMediaServer(media.port, media.handler) : null;
  // One teardown, however many signals arrive (Ctrl-C reaches the wrapper and this driver together) and whether a
  // signal or the end of the body asks for it. The handlers stay until it is done, so a repeat cannot kill the driver
  // before the app's process group is stopped.
  let tearingDown;
  const teardown = () => (tearingDown ??= stopIsolatedApp({ child, main, ports, report }));
  const onSignal = () => { teardown().finally(() => process.exit(143)); };
  let child;
  let main;
  let page;
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
  try {
    child = spawnIsolatedElectron({
      root,
      cwd: dir,
      args: [
        entry, `--user-data-dir=${profile}`, '--remote-debugging-address=127.0.0.1',
        `--remote-debugging-port=${ports.page}`, `--inspect=127.0.0.1:${ports.inspect}`, ...display.args,
        ...electronArgs,
      ],
      env: { TMPDIR: dir, NODE_ENV: 'production' },
      logPath: path.join(dir, 'app.log'),
    });
    [main, page] = await Promise.all([
      connectDebugger(ports.inspect, target => target.type === 'node'),
      connectDebugger(ports.page, target => target.type === 'page' && target.url.includes('index.html')),
    ]);
    await body({ main, page, child, dir, report, media: mediaServer });
    report.ok = true;
  } catch (error) {
    report.error = error.stack;
    console.error(error.stack);
    process.exitCode = 1;
  } finally {
    await teardown();
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
    page?.close();
    mediaServer?.close();
    writeFileSync(path.join(dir, 'report.json'), JSON.stringify(report, null, 2));
  }
  return report;
}
