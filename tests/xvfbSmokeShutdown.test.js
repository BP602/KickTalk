import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stopXvfb } from '../scripts/lib/isolated-gui-smoke.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WRAPPER = path.join(REPO, 'scripts/xvfb-smoke.mjs');

const until = async (predicate, what) => {
  for (let waited = 0; waited < 10_000; waited += 20) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${what}`);
};
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe('scripts/xvfb-smoke.mjs shutdown', () => {
  let dir;
  let wrapper;
  const state = name => path.join(dir, name);
  const pidOf = name => Number(readFileSync(state(name), 'utf8'));

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'xvfb-shutdown-'));
    // A stand-in Xvfb: reports display :77 on fd 3 after FAKE_XVFB_DELAY ms, then runs until terminated.
    writeFileSync(state('xvfb'), `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(process.env.FAKE_STATE + '/xvfb.pid', String(process.pid));
setTimeout(() => fs.writeSync(3, '77\\n'), Number(process.env.FAKE_XVFB_DELAY || 0));
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 1000);
`);
    chmodSync(state('xvfb'), 0o755);
    // A stand-in driver: counts the signals it receives and takes 300 ms to clean up after the first.
    writeFileSync(state('driver.cjs'), `
const fs = require('node:fs');
const state = process.env.FAKE_STATE;
let received = 0;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    received += 1;
    fs.writeFileSync(state + '/signals', String(received));
    if (received === 1) setTimeout(() => process.exit(143), 300);
  });
}
fs.writeFileSync(state + '/driver.pid', String(process.pid));
setInterval(() => {}, 1000);
`);
  });

  afterEach(() => {
    for (const name of ['driver.pid', 'xvfb.pid']) {
      if (existsSync(state(name)) && alive(pidOf(name))) process.kill(pidOf(name), 'SIGKILL');
    }
    if (wrapper?.exitCode === null) wrapper.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  });

  const start = (extraEnv = {}) => {
    const env = { ...process.env, KT_XVFB: state('xvfb'), FAKE_STATE: dir, ...extraEnv };
    delete env.DISPLAY;
    delete env.WAYLAND_DISPLAY;
    wrapper = spawn(process.execPath, [WRAPPER, state('driver.cjs')], { cwd: REPO, env, stdio: 'ignore' });
    return once(wrapper, 'exit');
  };

  it('forwards one termination to the driver however often it is signalled, then stops Xvfb', async () => {
    const exited = start();
    await until(() => existsSync(state('driver.pid')), 'the driver to start');

    wrapper.kill('SIGINT');
    await until(() => existsSync(state('signals')), 'the driver to receive the first signal');
    wrapper.kill('SIGINT');
    wrapper.kill('SIGTERM');
    const [code] = await exited;

    expect(readFileSync(state('signals'), 'utf8')).toBe('1');
    expect(code).toBe(143); // the driver's own exit status after its cleanup
    expect(alive(pidOf('xvfb.pid'))).toBe(false);
    expect(alive(pidOf('driver.pid'))).toBe(false);
  }, 20_000);

  it('stops Xvfb instead of orphaning it when terminated before it has reported a display', async () => {
    const exited = start({ FAKE_XVFB_DELAY: '60000' });
    await until(() => existsSync(state('xvfb.pid')), 'Xvfb to start');

    wrapper.kill('SIGTERM');
    const [code] = await exited;

    expect(code).toBe(143);
    expect(existsSync(state('driver.pid'))).toBe(false);
    await until(() => !alive(pidOf('xvfb.pid')), 'Xvfb to stop');
  }, 20_000);
});

describe('stopXvfb', () => {
  it('returns at once for a server that already exited', async () => {
    const server = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    await once(server, 'exit');
    await expect(Promise.race([
      stopXvfb(server).then(() => 'stopped'),
      new Promise(resolve => setTimeout(() => resolve('hung'), 2000)),
    ])).resolves.toBe('stopped');
  });
});
