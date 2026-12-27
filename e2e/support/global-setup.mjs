import { buildProblems } from '../../scripts/lib/build-inputs.mjs';
import { isolatedDisplay } from './display.mjs';

// Runs before any worker starts: refuses without the Gamescope or Xvfb isolation env, and refuses missing or stale
// outputs.
export default function globalSetup() {
  isolatedDisplay();
  const problems = buildProblems();
  if (problems.length) throw new Error(problems.join('\n'));
}
