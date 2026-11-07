#!/usr/bin/env node
// Runs each Playwright spec in e2e/ inside its own headless Gamescope session (Lavapipe renderer, DISPLAY and
// WAYLAND_DISPLAY removed), so no window ever reaches the maintainer's desktop. Gamescope crashes (exit 139) when a
// second app launches in the same session, so each spec file holds one test and gets a fresh compositor.
// Gamescope's own exit code is not the test result; each run is judged by its Playwright JSON report.
//   npm run test:e2e [-- spec-name ...]
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { REPO } from './lib/isolated-gui-smoke.mjs';

const GAMESCOPE = ['--backend', 'headless', '--prefer-vk-device', '10005:0000', '--expose-wayland', '--'];
const results = path.join(REPO, '.scratch', 'e2e', 'reports');
const wanted = process.argv.slice(2);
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

const summary = [];
for (const spec of specs) {
  const report = path.join(results, `${spec}.json`);
  const run = spawnSync('gamescope', [
    ...GAMESCOPE, 'env', 'KT_SMOKE_DISPLAY_ISOLATION=headless-gamescope', `PLAYWRIGHT_JSON_OUTPUT_NAME=${report}`,
    'npx', 'playwright', 'test', '--reporter=list,json', path.join('e2e', spec),
  ], { cwd: REPO, env, stdio: 'inherit' });
  if (run.error) throw run.error;
  const stats = existsSync(report) ? JSON.parse(readFileSync(report, 'utf8')).stats : null;
  const ok = Boolean(stats) && stats.expected > 0 && !stats.unexpected && !stats.flaky;
  summary.push({ spec, ok, passed: stats?.expected ?? 0, failed: stats?.unexpected ?? 0, gamescopeExit: run.status ?? run.signal });
}

console.table(summary);
if (summary.some(row => !row.ok)) process.exitCode = 1;
