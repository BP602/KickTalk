import { describe, expect, it } from 'vitest';
import { isolatedDisplay, verifyRunnerXvfb, XVFB_ISOLATION } from '../scripts/lib/isolated-gui-smoke.mjs';

// A synthetic /proc: runner 100 -> driver 200 -> this process 300; the runner's Xvfb is 150, listening on :99.
const UNIX = [
  'Num       RefCount Protocol Flags    Type St Inode Path',
  'ffff0001: 00000002 00000000 00010000 0001 01  5001 /tmp/.X11-unix/X99',
  'ffff0002: 00000002 00000000 00010000 0001 01  5002 @/tmp/.X11-unix/X99',
  'ffff0003: 00000002 00000000 00010000 0001 01  6001 /tmp/.X11-unix/X0',
].join('\n');
const stat = (pid, ppid) => `${pid} (node (x)) S ${ppid} 1 1 0 -1`;
const files = (overrides = {}) => ({
  '/proc/net/unix': UNIX,
  '/proc/150/fd': ['0', '7', '8'],
  '/proc/150/fd/0': 'pipe:[11]',
  '/proc/150/fd/7': 'socket:[5001]',
  '/proc/150/fd/8': 'socket:[5002]',
  '/proc/150/exe': '/usr/bin/Xvfb',
  '/proc/150/cmdline': '/usr/bin/Xvfb\0-displayfd\x003\0-screen\x000\x001280x900x24\0-nolisten\0tcp\0-extension\0GLX\0',
  '/proc/150/stat': stat(150, 100),
  '/proc/300/stat': stat(300, 200),
  '/proc/200/stat': stat(200, 100),
  '/proc/100/stat': stat(100, 1),
  ...overrides,
});
const system = (table) => ({
  read: (file) => {
    if (typeof table[file] !== 'string') throw new Error('ENOENT');
    return Buffer.from(table[file]);
  },
  readdir: (dir) => {
    if (!Array.isArray(table[dir])) throw new Error('ENOENT');
    return table[dir];
  },
  readlink: (file) => {
    if (typeof table[file] !== 'string') throw new Error('ENOENT');
    return table[file];
  },
  selfPid: 300,
});
const env = (extra = {}) => ({
  KT_SMOKE_DISPLAY_ISOLATION: XVFB_ISOLATION, KT_E2E_XVFB_DISPLAY: ':99', KT_XVFB_PID: '150', ...extra,
});
const verify = (table, extra) => () => verifyRunnerXvfb(env(extra), system(table));

describe('Xvfb display provisioned by the isolated runner', () => {
  it('accepts the runner-started Xvfb that owns the display', () => {
    expect(verify(files())).not.toThrow();
    const display = isolatedDisplay(env(), system(files()));
    expect(display).toEqual({ kind: 'xvfb', appEnv: { DISPLAY: ':99' }, args: ['--ozone-platform=x11', '--disable-gpu'] });
  });

  it('refuses a display name without the runner pid', () => {
    expect(verify(files(), { KT_XVFB_PID: undefined })).toThrow(/KT_XVFB_PID/);
    expect(verify(files(), { KT_XVFB_PID: '1' })).toThrow(/KT_XVFB_PID/);
  });

  it('refuses a display whose socket another server holds (the desktop X server)', () => {
    // :0 is served by pid 4242; the runner pid 150 does not hold its socket.
    expect(verify(files(), { KT_E2E_XVFB_DISPLAY: ':0' })).toThrow(/does not hold its socket/);
    expect(verify(files({ '/proc/150/fd': ['0'] }))).toThrow(/does not hold its socket/);
    expect(verify(files(), { KT_E2E_XVFB_DISPLAY: ':98' })).toThrow(/does not hold its socket/);
  });

  it('identifies Xvfb by its resolved executable, so a KT_XVFB symlink with another name is accepted', () => {
    const viaSymlink = files({ '/proc/150/cmdline': '/opt/tools/my-display\0-displayfd\x003\0-nolisten\0tcp\0' });
    expect(verify(viaSymlink)).not.toThrow();
    // A binary that merely calls itself Xvfb is not one.
    const impostor = files({ '/proc/150/exe': '/usr/libexec/Xorg', '/proc/150/cmdline': 'Xvfb\0-displayfd\x003\0-nolisten\0tcp\0' });
    expect(verify(impostor)).toThrow(/not a runner-style Xvfb/);
  });

  it('refuses a pid that is not a runner-style Xvfb', () => {
    expect(verify(files({ '/proc/150/exe': '/usr/libexec/Xorg' }))).toThrow(/not a runner-style Xvfb/);
    expect(verify(files({ '/proc/150/cmdline': '/usr/bin/Xvfb\0:99\0' }))).toThrow(/not a runner-style Xvfb/);
  });

  it('refuses an Xvfb the runner did not start for this process tree', () => {
    expect(verify(files({ '/proc/150/stat': stat(150, 555) }))).toThrow(/not an ancestor/);
    // pid 1 is everyone's ancestor and proves nothing.
    expect(verify(files({ '/proc/150/stat': stat(150, 1) }))).toThrow(/not an ancestor/);
  });

  it('refuses when the process table cannot be read', () => {
    expect(verify(files({ '/proc/150/cmdline': undefined }))).toThrow(/cannot verify/);
    expect(verify(files({ '/proc/150/exe': undefined }))).toThrow(/cannot verify/);
    expect(verify(files({ '/proc/net/unix': undefined }))).toThrow(/cannot verify/);
  });

  it('still refuses an inherited DISPLAY or WAYLAND_DISPLAY', () => {
    expect(() => isolatedDisplay(env({ DISPLAY: ':0' }), system(files()))).toThrow(/must be unset/);
    expect(() => isolatedDisplay(env({ WAYLAND_DISPLAY: 'wayland-0' }), system(files()))).toThrow(/must be unset/);
  });
});
