import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { REPO } from '../../scripts/lib/isolated-gui-smoke.mjs';
import { isolatedDisplay } from './display.mjs';

const newerThan = (dir, time) => readdirSync(dir, { withFileTypes: true }).some(entry => {
  const file = path.join(dir, entry.name);
  return entry.isDirectory() ? newerThan(file, time) : statSync(file).mtimeMs > time;
});

// Runs before any worker starts: refuses without the Gamescope or Xvfb isolation env, and refuses a missing or stale
// build.
export default function globalSetup() {
  isolatedDisplay();
  const entry = path.join(REPO, 'out', 'main', 'index.js');
  if (!existsSync(entry)) throw new Error('out/main/index.js is missing; run npx electron-vite build first');
  const builtAt = statSync(entry).mtimeMs;
  if (['src', 'utils'].some(dir => newerThan(path.join(REPO, dir), builtAt))) {
    throw new Error('out/ is older than src/ or utils/; run npx electron-vite build first');
  }
}
