#!/usr/bin/env node
// Runs one GUI smoke driver on a private Xvfb, for sandboxes without GPU device nodes (Gamescope needs /dev/dri).
// DISPLAY and WAYLAND_DISPLAY are removed before anything starts; the app is given only the Xvfb display, so no
// window reaches the maintainer's desktop. KT_XVFB overrides the Xvfb executable (default: Xvfb on PATH).
//   node scripts/xvfb-smoke.mjs scripts/gui-smoke/streamer-card-smoke.mjs [driver args]
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import os from 'node:os';
import { REPO, XVFB_ISOLATION, startXvfb, stopXvfb } from './lib/isolated-gui-smoke.mjs';

const [driver, ...driverArgs] = process.argv.slice(2);
if (!driver) throw new Error('usage: node scripts/xvfb-smoke.mjs <smoke driver> [driver args]');
const env = { ...process.env };
delete env.DISPLAY;
delete env.WAYLAND_DISPLAY;

// Shutdown is idempotent: the first SIGINT/SIGTERM is forwarded once (a Ctrl-C also reaches the driver directly, which
// tears down once however often it is signalled), later ones are ignored until the display is gone. The handlers are
// installed before Xvfb starts, so a signal during startup stops the server instead of orphaning it.
let stopping;
let run;
const abortStartup = new AbortController();
const interrupt = signal => () => {
  if (stopping) return;
  stopping = signal;
  if (run) run.kill(signal);
  else abortStartup.abort(new Error(`interrupted by ${signal} while starting Xvfb`));
};
const onTerm = interrupt('SIGTERM');
const onInt = interrupt('SIGINT');
process.on('SIGTERM', onTerm);
process.on('SIGINT', onInt);
const exitCode = signal => 128 + (os.constants.signals[signal] ?? 0);

let started;
try {
  started = await startXvfb({ env, signal: abortStartup.signal, detached: true });
  if (stopping) {
    process.exitCode = exitCode(stopping);
  } else {
    const { server, display, pid } = started;
    run = spawn(process.execPath, [driver, ...driverArgs], {
      cwd: REPO,
      env: { ...env, KT_SMOKE_DISPLAY_ISOLATION: XVFB_ISOLATION, KT_E2E_XVFB_DISPLAY: display, KT_XVFB_PID: String(pid) },
      stdio: 'inherit',
    });
    // The app has no display without Xvfb; end the run rather than leave it hanging.
    server.once('exit', () => { if (run.exitCode === null && run.signalCode === null) run.kill('SIGTERM'); });
    const [code, signal] = await once(run, 'exit');
    process.exitCode = code ?? exitCode(signal ?? stopping);
  }
} catch (error) {
  if (!stopping) throw error;
  process.exitCode = exitCode(stopping);
} finally {
  if (started) await stopXvfb(started.server);
  process.off('SIGTERM', onTerm);
  process.off('SIGINT', onInt);
}
