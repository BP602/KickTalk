#!/usr/bin/env node
// Runs one GUI smoke driver on a private Xvfb, for sandboxes without GPU device nodes (Gamescope needs /dev/dri).
// DISPLAY and WAYLAND_DISPLAY are removed before anything starts; the app is given only the Xvfb display, so no
// window reaches the maintainer's desktop. KT_XVFB overrides the Xvfb executable (default: Xvfb on PATH).
//   node scripts/xvfb-smoke.mjs scripts/gui-smoke/streamer-card-smoke.mjs [driver args]
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { REPO, XVFB_ISOLATION, startXvfb, stopXvfb } from './lib/isolated-gui-smoke.mjs';

const [driver, ...driverArgs] = process.argv.slice(2);
if (!driver) throw new Error('usage: node scripts/xvfb-smoke.mjs <smoke driver> [driver args]');
const env = { ...process.env };
delete env.DISPLAY;
delete env.WAYLAND_DISPLAY;

const { server, display } = await startXvfb({ env });
try {
  const run = spawn(process.execPath, [driver, ...driverArgs], {
    cwd: REPO,
    env: { ...env, KT_SMOKE_DISPLAY_ISOLATION: XVFB_ISOLATION, KT_E2E_XVFB_DISPLAY: display },
    stdio: 'inherit',
  });
  const [code] = await once(run, 'exit');
  process.exitCode = code ?? 1;
} finally {
  await stopXvfb(server);
}
