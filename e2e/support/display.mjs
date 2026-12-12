// The isolated display an e2e run uses, chosen by scripts/e2e-isolated.mjs; anything else is refused.
//   - Gamescope (default): the app gets only the gamescope-* Wayland socket.
//   - Xvfb (--xvfb): the app gets only the DISPLAY of the Xvfb the runner started for this spec. The runner removes the
//     inherited DISPLAY and WAYLAND_DISPLAY and passes the Xvfb display as KT_E2E_XVFB_DISPLAY. Xvfb needs no GPU
//     device nodes, so the app also runs with --disable-gpu.
import { assertIsolatedDisplay } from '../../scripts/lib/isolated-gui-smoke.mjs';

export const XVFB_ISOLATION = 'headless-xvfb';

export function isolatedDisplay(env = process.env) {
  if (env.KT_SMOKE_DISPLAY_ISOLATION !== XVFB_ISOLATION) {
    assertIsolatedDisplay(env);
    return { kind: 'gamescope', appEnv: {}, args: ['--ozone-platform=wayland'] };
  }
  if (env.DISPLAY || env.WAYLAND_DISPLAY) {
    throw new Error('e2e refused: DISPLAY and WAYLAND_DISPLAY must be unset in Xvfb mode; run it through npm run test:e2e -- --xvfb.');
  }
  if (!/^:\d+$/.test(env.KT_E2E_XVFB_DISPLAY || '')) {
    throw new Error('e2e refused: KT_E2E_XVFB_DISPLAY must name the Xvfb display started by npm run test:e2e -- --xvfb.');
  }
  return { kind: 'xvfb', appEnv: { DISPLAY: env.KT_E2E_XVFB_DISPLAY }, args: ['--ozone-platform=x11', '--disable-gpu'] };
}
