import { defineConfig } from '@playwright/test';

// Electron specs for the built app. `npm run test:e2e` (scripts/e2e-isolated.mjs) runs each spec in its own headless
// Gamescope; globalSetup refuses any other display before an app launches. Not part of CI, which has no isolated display.
export default defineConfig({
  testDir: 'e2e',
  testMatch: '**/*.e2e.mjs',
  globalSetup: './e2e/support/global-setup.mjs',
  outputDir: '.scratch/e2e/results',
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: 'list',
});
