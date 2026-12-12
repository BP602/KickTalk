#!/usr/bin/env node
// Runs each Playwright spec in e2e/ on its own isolated display, so no window ever reaches the maintainer's desktop.
// DISPLAY and WAYLAND_DISPLAY are removed before anything starts.
//   - Default: a headless Gamescope session per spec (Lavapipe renderer). Gamescope crashes (exit 139) when a second
//     app launches in the same session, so each spec file holds one test and gets a fresh compositor. It needs the GPU
//     device nodes (/dev/dri), even for Lavapipe.
//   - --xvfb: a private Xvfb per spec instead, for sandboxes without GPU device nodes. Xvfb picks a free display number
//     itself (-displayfd) and listens on no TCP port; see e2e/support/display.mjs for what the app is given.
//     KT_XVFB overrides the Xvfb executable (default: Xvfb on PATH).
// The display server's exit code is not the test result; each run is judged by its Playwright JSON report.
//   npm run test:e2e [-- [--xvfb] spec-name ...]
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { REPO } from './lib/isolated-gui-smoke.mjs';
import { XVFB_ISOLATION } from '../e2e/support/display.mjs';

const GAMESCOPE = ['--backend', 'headless', '--prefer-vk-device', '10005:0000', '--expose-wayland', '--'];
const XVFB = process.env.KT_XVFB || 'Xvfb';
const results = path.join(REPO, '.scratch', 'e2e', 'reports');
const args = process.argv.slice(2);
const useXvfb = args.includes('--xvfb');
const wanted = args.filter(arg => arg !== '--xvfb');
const specs = readdirSync(path.join(REPO, 'e2e'))
  .filter(name => name.endsWith('.e2e.mjs'))
  .filter(name => !wanted.length || wanted.some(want => name.startsWith(want)))
  .sort();
if (!specs.length) throw new Error(`no e2e specs match ${wanted.join(', ') || 'e2e/*.e2e.mjs'}`);

rmSync(results, { recursive: true, force: true });
mkdirSync(results, { recursive: true });
const env = { ...process.env };
delete env.DISPLAY;
delete env.WAYLAND_DISPLAY;

// Resolves once Xvfb has written its display number to fd 3, which it does only after it accepts connections.
function startXvfb() {
  return new Promise((resolve, reject) => {
    const server = spawn(XVFB, ['-displayfd', '3', '-screen', '0', '1280x900x24', '-nolisten', 'tcp', '-extension', 'GLX'], {
      env,
      stdio: ['ignore', 'ignore', 'inherit', 'pipe'],
    });
    let written = '';
    server.once('error', error => reject(error.code === 'ENOENT'
      ? new Error(`${XVFB} not found: install Xvfb (Fedora: xorg-x11-server-Xvfb) or set KT_XVFB to its path`)
      : error));
    server.once('exit', (code, signal) => reject(new Error(`Xvfb exited before reporting a display (code=${code} signal=${signal})`)));
    server.stdio[3].on('data', chunk => {
      written += chunk;
      if (written.includes('\n')) resolve({ server, display: `:${written.trim()}` });
    });
  });
}

async function runSpec(spec, report) {
  const playwright = ['npx', 'playwright', 'test', '--reporter=list,json', path.join('e2e', spec)];
  if (!useXvfb) {
    return spawnSync('gamescope', [
      ...GAMESCOPE, 'env', 'KT_SMOKE_DISPLAY_ISOLATION=headless-gamescope', `PLAYWRIGHT_JSON_OUTPUT_NAME=${report}`, ...playwright,
    ], { cwd: REPO, env, stdio: 'inherit' });
  }
  const { server, display } = await startXvfb();
  try {
    return spawnSync(playwright[0], playwright.slice(1), {
      cwd: REPO,
      env: { ...env, KT_SMOKE_DISPLAY_ISOLATION: XVFB_ISOLATION, KT_E2E_XVFB_DISPLAY: display, PLAYWRIGHT_JSON_OUTPUT_NAME: report },
      stdio: 'inherit',
    });
  } finally {
    const exited = once(server, 'exit');
    server.kill('SIGTERM');
    await exited;
  }
}

const summary = [];
for (const spec of specs) {
  const report = path.join(results, `${spec}.json`);
  const run = await runSpec(spec, report);
  if (run.error) throw run.error;
  const stats = existsSync(report) ? JSON.parse(readFileSync(report, 'utf8')).stats : null;
  const ok = Boolean(stats) && stats.expected > 0 && !stats.unexpected && !stats.flaky;
  summary.push({ spec, ok, passed: stats?.expected ?? 0, failed: stats?.unexpected ?? 0, exit: run.status ?? run.signal });
}

console.table(summary);
if (summary.some(row => !row.ok)) process.exitCode = 1;
