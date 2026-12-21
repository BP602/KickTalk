// The isolated display an e2e run uses, chosen by scripts/e2e-isolated.mjs; anything else is refused. The rules live
// in scripts/lib/isolated-gui-smoke.mjs, shared with the GUI smoke drivers.
export { XVFB_ISOLATION, isolatedDisplay } from '../../scripts/lib/isolated-gui-smoke.mjs';
