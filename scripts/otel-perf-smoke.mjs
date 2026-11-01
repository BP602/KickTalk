#!/usr/bin/env node
// Isolated performance-telemetry smoke against local LGTM (loopback only; no account, Kick traffic or live chat).
//
//   npm run build
//   env -u DISPLAY -u WAYLAND_DISPLAY gamescope --backend headless --expose-wayland -- env KT_SMOKE_DISPLAY_ISOLATION=headless-gamescope node scripts/otel-perf-smoke.mjs run <runName> --ozone-platform=wayland
//   node scripts/otel-perf-smoke.mjs readback <runName>
//
// `run` starts the production build with a fresh profile and OTLP to 127.0.0.1:4318 (5 s export interval).
// Through the main-process inspector it steps the native window through focused, hidden, unfocused, minimized and
// restored states, and through the renderer preload bridge it turns telemetry off and back on at runtime, then quits.
// At every phase boundary it records Electron's cumulative CPU per process and the kernel's utime+stime from
// /proc/<pid>/stat, an independent OS reference for the CPU counter. OTEL_PERF_BOOT=off starts with telemetry
// disabled and only the first phase, as a boot-time opt-out control.
// `readback` queries the local LGTM Prometheus for samples stored inside each phase (raw timestamps, so earlier
// runs' samples are excluded) and reports gauge averages, counter rates, the CPU cross-check and the opt-out check.
import { spawn, execFile } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNS = path.join(ROOT, '.scratch', 'otel-perf');
const CONTAINER = 'kicktalk-lgtm';
const PROMETHEUS = 'http://127.0.0.1:9090';
const RENDERER_DEBUG_PORT = 9222;
const MAIN_INSPECT_PORT = 9230;
const SELECTOR = '{__name__=~"kicktalk_(up_ratio|process_.+|gpu_.+|window_.+|renderer_.+)",service_name="kicktalk"}';
const ELECTRON = "(process.mainModule ? process.mainModule.require('electron') : require('electron'))";
const SERIES_IGNORED = new Set(['__name__', 'job', 'host_name', 'service_name', 'service_version']);
const OPT_OUT_SLACK_MS = 10000;
// Linux USER_HZ: /proc utime and stime are in clock ticks of 1/100 s on every mainstream distribution.
const CLOCK_TICKS_PER_SECOND = 100;

const PHASES = [
  { name: 'visible', ms: 30000, enter: 'focus' },
  { name: 'hidden', ms: 25000, enter: 'hide' },
  { name: 'visible_unfocused', ms: 20000, enter: 'showUnfocused' },
  { name: 'minimized', ms: 20000, enter: 'minimize' },
  { name: 'restored', ms: 15000, enter: 'restore' },
  { name: 'telemetry_disabled', ms: 40000, enter: 'disable' },
  { name: 'telemetry_enabled', ms: 20000, enter: 'enable' },
];

const WINDOW_ACTIONS = {
  focus: 'w.showInactive();',
  hide: 'w.hide();',
  showUnfocused: 'w.showInactive(); w.blur();',
  minimize: 'w.showInactive(); w.minimize();',
  restore: 'w.restore(); w.showInactive();',
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isCounter = (name) => name.endsWith('_total');

async function waitFor(label, timeoutMs, probe) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(500);
  }
  throw new Error(`timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

const listTargets = async (port) => (await fetch(`http://127.0.0.1:${port}/json/list`)).json();

function cdpEvaluate(url, expression) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error('CDP evaluate timed out'));
    }, 20000);
    socket.onopen = () => socket.send(JSON.stringify({
      id: 1,
      method: 'Runtime.evaluate',
      params: { expression, awaitPromise: true, returnByValue: true },
    }));
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.id !== 1) return;
      clearTimeout(timer);
      socket.close();
      if (message.result?.exceptionDetails) {
        reject(new Error(message.result.exceptionDetails.exception?.description ?? 'evaluation failed'));
      } else {
        resolve(message.result?.result?.value);
      }
    };
    socket.onerror = () => {
      clearTimeout(timer);
      reject(new Error('CDP socket error'));
    };
  });
}

// utime and stime are fields 14 and 15 of /proc/<pid>/stat; the command name in parentheses may contain spaces.
function readKernelTicks(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return Number(fields[11]) + Number(fields[12]);
  } catch {
    return null;
  }
}

async function run(runName, electronArgs) {
  if (process.env.KT_SMOKE_DISPLAY_ISOLATION !== 'headless-gamescope' || !process.env.WAYLAND_DISPLAY?.startsWith('gamescope-')) {
    throw new Error('GUI smoke requires an isolated headless Gamescope display; refusing to open windows on the desktop. See the command at the top of this script.');
  }
  const appEntry = path.join(ROOT, 'out', 'main', 'index.js');
  if (!existsSync(appEntry)) throw new Error('out/main/index.js is missing; run npm run build first');
  const bootEnabled = process.env.OTEL_PERF_BOOT !== 'off';
  const phases = bootEnabled ? PHASES : PHASES.slice(0, 1);
  const runDir = path.join(RUNS, runName);
  const profile = path.join(runDir, 'profile');
  const tmp = path.join(ROOT, '.scratch', 'tmp');
  mkdirSync(profile, { recursive: true });
  mkdirSync(tmp, { recursive: true });
  writeFileSync(path.join(profile, 'config.json'), JSON.stringify({ telemetry: { enabled: bootEnabled } }));

  const env = {
    ...process.env,
    TMPDIR: tmp,
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318',
    OTEL_EXPORTER_OTLP_HEADERS: '',
    OTEL_METRICS_EXPORTER: 'otlp',
    OTEL_METRIC_EXPORT_INTERVAL: '5000',
    OTEL_METRIC_EXPORT_TIMEOUT: '4000',
    OTEL_SERVICE_NAME: 'kicktalk',
  };
  const log = createWriteStream(path.join(runDir, 'electron.log'));
  const child = spawn(path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron'), [
    '.',
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${RENDERER_DEBUG_PORT}`,
    `--inspect=${MAIN_INSPECT_PORT}`,
    ...electronArgs,
  ], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  const timeline = { runName, electronArgs, bootEnabled, startedAt: new Date().toISOString(), phases: [] };

  try {
    const page = await waitFor('renderer page', 90000, async () => (await listTargets(RENDERER_DEBUG_PORT))
      .find((target) => target.type === 'page' && target.url.includes('index.html')));
    const main = await waitFor('main inspector', 30000, async () => (await listTargets(MAIN_INSPECT_PORT))
      .find((target) => target.type === 'node'));
    const mainEval = (expression) => cdpEvaluate(main.webSocketDebuggerUrl, expression);
    const rendererEval = (expression) => cdpEvaluate(page.webSocketDebuggerUrl, expression);
    await waitFor('renderer bridge', 60000, () => rendererEval('Boolean(window.app?.store?.set)'));
    // Synthetic scroll events at 2 Hz drive the renderer scroll-response signal. They are dispatched on the document, not on chat content.
    await rendererEval(`window.__ktSmokeScroll = setInterval(() => document.dispatchEvent(new Event('scroll')), 500); true`);

    const windowState = (action = '') => mainEval(`(() => {
      const { BrowserWindow } = ${ELECTRON};
      const w = BrowserWindow.getAllWindows()[0];
      ${action}
      return { visible: w.isVisible(), minimized: w.isMinimized(), focused: w.isFocused() };
    })()`);
    const snapshot = async () => {
      const procs = await mainEval(`${ELECTRON}.app.getAppMetrics().map((m) => ({
        type: m.type, pid: m.pid, electronCumulativeCpuSeconds: m.cpu.cumulativeCPUUsage,
      }))`);
      return { t: Date.now(), procs: procs.map((proc) => ({ ...proc, kernelTicks: readKernelTicks(proc.pid) })) };
    };

    timeline.processesAtStart = (await snapshot()).procs.map(({ type, pid }) => ({ type, pid }));
    for (const phase of phases) {
      const before = await snapshot();
      const startMs = Date.now();
      if (phase.enter === 'enable' || phase.enter === 'disable') {
        const enabled = phase.enter === 'enable';
        await rendererEval(`window.app.store.set('telemetry', { enabled: ${enabled} }).then(() => true)`);
      } else {
        await windowState(WINDOW_ACTIONS[phase.enter]);
      }
      await sleep(phase.ms);
      const endMs = Date.now();
      const after = await snapshot();
      timeline.phases.push({ name: phase.name, startMs, endMs, window: await windowState(), document: await rendererEval('({ visibilityState: document.visibilityState, hidden: document.hidden, focused: document.hasFocus() })'), before, after });
    }

    await rendererEval('clearInterval(window.__ktSmokeScroll); true').catch(() => {});
    await mainEval(`${ELECTRON}.app.quit()`).catch(() => {});
    timeline.exit = await Promise.race([exited, sleep(20000).then(() => null)]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      timeline.exit = 'killed';
    }
    timeline.endedAt = new Date().toISOString();
    writeFileSync(path.join(runDir, 'timeline.json'), JSON.stringify(timeline, null, 2));
    log.end();
  }
  console.log(`run ${runName}: ${timeline.phases.length} phases, exit=${JSON.stringify(timeline.exit)}`);
  console.log(`timeline: ${path.join(runDir, 'timeline.json')}`);
}

async function promQuery(pathname, params) {
  const args = ['exec', CONTAINER, 'curl', '-sS', '-G', '--max-time', '20'];
  for (const [key, value] of Object.entries(params)) args.push('--data-urlencode', `${key}=${value}`);
  args.push(`${PROMETHEUS}${pathname}`);
  const { stdout } = await execFileAsync('podman', args, { maxBuffer: 64 * 1024 * 1024 });
  const json = JSON.parse(stdout);
  if (json.status !== 'success') throw new Error(`Prometheus ${pathname} failed: ${json.error ?? 'unknown'}`);
  return json.data;
}

function seriesKey(metric) {
  const labels = Object.entries(metric)
    .filter(([key]) => !SERIES_IGNORED.has(key))
    .map(([key, value]) => `${key}=${value}`)
    .sort();
  return `${metric.__name__}{${labels.join(',')}}`;
}

// Per role and phase: CPU percent from the kernel (/proc), from Electron's cumulative counter, over the same pids.
function cpuReference(phase) {
  const roles = new Map();
  const { before, after } = phase;
  const seconds = (after.t - before.t) / 1000;
  for (const late of after.procs) {
    const early = before.procs.find((proc) => proc.pid === late.pid && proc.type === late.type);
    if (!early || early.kernelTicks === null || late.kernelTicks === null) continue;
    const role = roles.get(late.type) ?? { kernelPercent: 0, electronPercent: 0 };
    role.kernelPercent += ((late.kernelTicks - early.kernelTicks) / CLOCK_TICKS_PER_SECOND) / seconds * 100;
    role.electronPercent += ((late.electronCumulativeCpuSeconds - early.electronCumulativeCpuSeconds) / seconds) * 100;
    roles.set(late.type, role);
  }
  return roles;
}

async function readback(runName) {
  const runDir = path.join(RUNS, runName);
  const timeline = JSON.parse(readFileSync(path.join(runDir, 'timeline.json'), 'utf8'));
  const { phases } = timeline;
  const spanSeconds = Math.ceil((phases.at(-1).endMs - phases[0].startMs) / 1000) + 30;
  const raw = await promQuery('/api/v1/query', {
    query: `${SELECTOR}[${spanSeconds}s]`,
    time: phases.at(-1).endMs / 1000 + 10,
  });

  // seriesKey -> phase name -> value. Gauges are averages of stored samples; counters are rates per second.
  const table = new Map();
  const record = (key, phaseName, value) => {
    if (!table.has(key)) table.set(key, new Map());
    table.get(key).set(phaseName, value);
  };
  const samplesPerPhase = new Map(phases.map((phase) => [phase.name, 0]));
  for (const series of raw.result) {
    const name = series.metric.__name__;
    const key = seriesKey(series.metric);
    const points = series.values.map(([ts, value]) => ({ ts: Number(ts) * 1000, value: Number(value) }));
    for (const phase of phases) {
      const inPhase = points.filter((point) => point.ts >= phase.startMs && point.ts < phase.endMs);
      if (inPhase.length === 0) continue;
      samplesPerPhase.set(phase.name, samplesPerPhase.get(phase.name) + inPhase.length);
      if (isCounter(name)) {
        if (inPhase.length < 2) continue;
        const first = inPhase[0];
        const last = inPhase.at(-1);
        const rate = (last.value - first.value) / ((last.ts - first.ts) / 1000);
        record(key, phase.name, rate);
        if (name === 'kicktalk_process_cpu_seconds_total') {
          record(key.replace('kicktalk_process_cpu_seconds_total', 'counter_cpu_percent'), phase.name, rate * 100);
        }
      } else {
        record(key, phase.name, inPhase.reduce((sum, point) => sum + point.value, 0) / inPhase.length);
      }
    }
  }

  console.log(['series', ...phases.map((phase) => phase.name)].join('\t'));
  console.log(['stored_samples_all_series', ...phases.map((phase) => samplesPerPhase.get(phase.name))].join('\t'));
  for (const [key, cells] of [...table].sort(([a], [b]) => a.localeCompare(b))) {
    console.log([key, ...phases.map((phase) => cells.get(phase.name)?.toFixed(3) ?? '-')].join('\t'));
  }

  console.log('cpu_reference (percent of one core; kernel /proc vs Electron cumulative CPU per role):');
  for (const phase of phases) {
    for (const [role, values] of cpuReference(phase)) {
      console.log(`  ${phase.name}\t${role}\tkernel=${values.kernelPercent.toFixed(3)}\telectron=${values.electronPercent.toFixed(3)}`);
    }
  }

  const off = phases.find((phase) => phase.name === 'telemetry_disabled');
  if (!off) {
    console.log(`no runtime opt-out phase; stored samples in the boot-disabled run: ${[...samplesPerPhase.values()].reduce((a, b) => a + b, 0)} (expect 0)`);
    return;
  }
  // After a 10 s in-flight allowance, the disabled phase must store no gauge samples and no counter may take a new value.
  const inOffWindow = (ts) => ts * 1000 >= off.startMs + OPT_OUT_SLACK_MS && ts * 1000 < off.endMs;
  let gaugeSamplesAfterOptOut = 0;
  const countersChanged = [];
  for (const series of raw.result) {
    const within = series.values.filter(([ts]) => inOffWindow(Number(ts)));
    if (within.length === 0) continue;
    if (isCounter(series.metric.__name__)) {
      if (new Set(within.map(([, value]) => value)).size > 1) countersChanged.push(seriesKey(series.metric));
    } else {
      gaugeSamplesAfterOptOut += within.length;
    }
  }
  console.log(`opt-out gauge samples stored after 10 s of telemetry_disabled: ${gaugeSamplesAfterOptOut} (expect 0)`);
  console.log(`opt-out counter series taking new values: ${countersChanged.length} (expect 0)`);
  for (const key of countersChanged) console.log(`  changed: ${key}`);
}

const [command, runName, ...rest] = process.argv.slice(2);
if (!runName || !['run', 'readback'].includes(command)) {
  console.error('usage: node scripts/otel-perf-smoke.mjs run <runName> [electron args] | readback <runName>');
  process.exit(2);
}
if (command === 'run') await run(runName, rest);
else await readback(runName);
