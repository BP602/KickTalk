import { defineConfig } from "@playwright/test";
import path from "node:path";
import { REPO } from "../../scripts/lib/isolated-gui-smoke.mjs";

// Runs one Playwright spec from anywhere in the checkout, usually .scratch, on the private Xvfb that
// scripts/xvfb-smoke.mjs starts: KT_SPEC=.scratch/my-task/check.spec.mjs npm run test:gui-spec
if (!process.env.KT_SPEC)
  throw new Error("set KT_SPEC to the spec file to run");
const spec = path.resolve(REPO, process.env.KT_SPEC);
// Playwright clears its output folder at startup and the app fixture clears its profile, so every run needs its own. The
// Xvfb pid is unique among running specs and the same in Playwright's workers, which load this file again.
const runDir = path.join(
  REPO,
  ".scratch",
  "gui-spec",
  `${path.basename(spec, ".mjs")}-${process.env.KT_XVFB_PID}`,
);
process.env.KT_E2E_DIR = runDir;

export default defineConfig({
  testDir: path.dirname(spec),
  testMatch: path.basename(spec),
  globalSetup: "./global-setup.mjs",
  outputDir: path.join(runDir, "results"),
  workers: 1,
  retries: 0,
  timeout: 180_000,
  expect: { timeout: 15_000 },
  reporter: "list",
});
