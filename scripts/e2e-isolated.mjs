#!/usr/bin/env node
// Runs each Playwright spec in e2e/ on its own isolated display, so no window ever reaches the maintainer's desktop.
// DISPLAY and WAYLAND_DISPLAY are removed before anything starts.
//   - Default: a headless Gamescope session per spec (Lavapipe renderer), one spec at a time. Gamescope crashes (exit
//     139) when a second app launches in the same session, so each spec file holds one test and gets a fresh
//     compositor. It needs the GPU device nodes (/dev/dri), even for Lavapipe.
//   - --xvfb: a private Xvfb per spec instead, for sandboxes without GPU device nodes. Xvfb picks a free display number
//     itself (-displayfd) and listens on no TCP port; see e2e/support/display.mjs for what the app is given.
//     KT_XVFB overrides the Xvfb executable (default: Xvfb on PATH). Specs run in parallel: --jobs N sets how many at
//     once (default: $KT_JOBS, which a shared test lane sets, or else half the CPU threads, at most 8), and each spec's
//     output is printed when it ends.
// The display server's exit code is not the test result; each run is judged by its Playwright JSON report.
// Every invocation keeps its reports, results and app profiles in its own .scratch/e2e/run-<pid>, so several can run at
// once. Folders of finished runs are removed when the next one starts.
//   npm run test:e2e [-- [--xvfb [--jobs N]] spec-name ...]
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { REPO, XVFB_ISOLATION, startXvfb, stopXvfb } from './lib/isolated-gui-smoke.mjs';
import { buildProblems } from './lib/build-inputs.mjs';

const GAMESCOPE = ['--backend', 'headless', '--prefer-vk-device', '10005:0000', '--expose-wayland', '--'];
const PLAYWRIGHT = path.join('node_modules', '@playwright', 'test', 'cli.js');
// Several times longer than the rest. Started last, they would hold up the whole run.
const LONGEST = ['mention-jump.e2e.mjs', 'twitch-paired.e2e.mjs'];

const { values: options, positionals: wanted } = parseArgs({
  allowPositionals: true,
  options: { xvfb: { type: 'boolean', default: false }, jobs: { type: 'string' } },
});
if (options.jobs !== undefined && !options.xvfb) throw new Error('--jobs needs --xvfb; Gamescope runs one spec at a time');
const jobs = Number(options.jobs ?? (process.env.KT_JOBS || Math.min(8, Math.max(1, Math.floor(os.availableParallelism() / 2)))));
if (!Number.isInteger(jobs) || jobs < 1) throw new Error(`--jobs must be a whole number of at least 1, got ${options.jobs ?? process.env.KT_JOBS}`);
const specs = readdirSync(path.join(REPO, 'e2e'))
  .filter(name => name.endsWith('.e2e.mjs'))
  .filter(name => !wanted.length || wanted.some(want => name.startsWith(want)))
  .sort();
if (!specs.length) throw new Error(`no e2e specs match ${wanted.join(', ') || 'e2e/*.e2e.mjs'}`);

// Checked before any display or app starts, so a bad setup fails the run without launching anything.
const can = (file, mode) => {
  try {
    accessSync(file, mode);
    return true;
  } catch {
    return false;
  }
};
const onPath = name => {
  if (name.includes('/')) return can(path.resolve(name), constants.X_OK);
  return (process.env.PATH ?? '').split(path.delimiter).some(dir => dir && can(path.join(dir, name), constants.X_OK));
};
const renderNode = () => existsSync('/dev/dri')
  && readdirSync('/dev/dri').some(name => name.startsWith('renderD') && can(path.join('/dev/dri', name), constants.R_OK | constants.W_OK));
const displayProblems = options.xvfb
  ? (onPath(process.env.KT_XVFB || 'Xvfb') ? [] : ['Xvfb not found; set KT_XVFB to its path, or drop --xvfb'])
  : [
    ...(onPath('gamescope') ? [] : ['gamescope not on PATH; pass --xvfb']),
    ...(renderNode() ? [] : ['no readable and writable /dev/dri render node; pass --xvfb']),
  ];
const preflight = [...buildProblems(), ...displayProblems];
if (preflight.length) throw new Error(`e2e preflight failed:\n- ${preflight.join('\n- ')}`);

const running = pid => {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
};
const base = path.join(REPO, '.scratch', 'e2e');
mkdirSync(base, { recursive: true });
for (const name of readdirSync(base)) {
  const pid = /^run-(\d+)$/.exec(name)?.[1];
  if (pid && !running(Number(pid))) rmSync(path.join(base, name), { recursive: true, force: true });
}
const runDir = path.join(base, `run-${process.pid}`);
rmSync(runDir, { recursive: true, force: true });
mkdirSync(path.join(runDir, 'reports'), { recursive: true });

const env = { ...process.env, KT_E2E_DIR: runDir };
delete env.DISPLAY;
delete env.WAYLAND_DISPLAY;
const reportOf = spec => path.join(runDir, 'reports', `${spec}.json`);
const playwrightArgs = spec => [PLAYWRIGHT, 'test', '--reporter=list,json', `--output=${path.join(runDir, 'results', spec)}`, path.join('e2e', spec)];

const summary = [];
function record(spec, exit) {
  const stats = existsSync(reportOf(spec)) ? JSON.parse(readFileSync(reportOf(spec), 'utf8')).stats : null;
  const ok = Boolean(stats) && stats.expected > 0 && !stats.unexpected && !stats.flaky;
  summary.push({ spec, ok, passed: stats?.expected ?? 0, failed: stats?.unexpected ?? 0, exit });
}

function runInGamescope(spec) {
  const run = spawnSync('gamescope', [
    ...GAMESCOPE, 'env', 'KT_SMOKE_DISPLAY_ISOLATION=headless-gamescope', `PLAYWRIGHT_JSON_OUTPUT_NAME=${reportOf(spec)}`,
    process.execPath, ...playwrightArgs(spec),
  ], { cwd: REPO, env, stdio: 'inherit' });
  if (run.error) throw run.error;
  record(spec, run.status ?? run.signal);
}

// Specs and displays get their own process groups, so an interrupt reaches each one once, through here: Playwright
// closes its app first, and only then is the display stopped.
let interrupted;
const active = new Set();
async function runOnXvfb(spec) {
  const { server, display, pid } = await startXvfb({ env, detached: true });
  try {
    if (interrupted) return;
    const run = spawn(process.execPath, playwrightArgs(spec), {
      cwd: REPO,
      env: { ...env, KT_SMOKE_DISPLAY_ISOLATION: XVFB_ISOLATION, KT_E2E_XVFB_DISPLAY: display, KT_XVFB_PID: String(pid), PLAYWRIGHT_JSON_OUTPUT_NAME: reportOf(spec) },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    active.add(run);
    const output = [];
    for (const stream of [run.stdout, run.stderr]) stream.on('data', chunk => output.push(chunk));
    const [code, signal] = await once(run, 'close');
    active.delete(run);
    process.stdout.write(Buffer.concat(output));
    record(spec, code ?? signal);
  } finally {
    await stopXvfb(server);
  }
}

if (options.xvfb) {
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      if (interrupted) return;
      interrupted = signal;
      for (const run of active) run.kill('SIGINT');
    });
  }
  const queue = [...specs.filter(spec => LONGEST.includes(spec)), ...specs.filter(spec => !LONGEST.includes(spec))];
  const work = async () => {
    while (queue.length && !interrupted) await runOnXvfb(queue.shift());
  };
  // Every worker finishes and stops its display before an error is reported.
  const results = await Promise.allSettled(Array.from({ length: Math.min(jobs, queue.length) }, work));
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
} else {
  for (const spec of specs) runInGamescope(spec);
}

console.table(summary.sort((a, b) => a.spec.localeCompare(b.spec)));
console.log(`Reports and app logs: ${path.relative(REPO, runDir)}`);
if (interrupted) process.exitCode = 128 + os.constants.signals[interrupted];
else if (summary.length !== specs.length || summary.some(row => !row.ok)) process.exitCode = 1;
