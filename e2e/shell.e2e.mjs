import { isolatedDisplay } from './support/display.mjs';
import { expect, test } from './support/fixtures.mjs';

test('launches the built app from out/ with the isolated display and renders the chat shell', async ({ app }) => {
  const { electronApp, page } = app;
  await expect(page.locator('.chatPageContainer')).toBeVisible();
  await expect(page.locator('.chatWrapper .chatNavigation')).toBeVisible();
  await expect(page.locator('.chatContent')).toBeVisible();
  await expect(page.locator('.titleBarSignInBtn')).toHaveAccessibleName('Sign in to Kick');
  await expect(page.locator('.titleBarSettingsBtn')).toHaveAccessibleName('Settings');

  // The app sees only the isolated display: the gamescope-* socket, or the runner's own Xvfb.
  const display = isolatedDisplay();
  const env = await electronApp.evaluate(() => ({ display: process.env.DISPLAY ?? null, wayland: process.env.WAYLAND_DISPLAY ?? null }));
  expect(env).toEqual(display.kind === 'xvfb'
    ? { display: display.appEnv.DISPLAY, wayland: null }
    : { display: null, wayland: expect.stringMatching(/^gamescope-/) });

  // The app's focus() requests are no-ops and every show goes through showInactive() (see e2e/support/electron-entry.cjs).
  const calls = await electronApp.evaluate(() => globalThis.__ktE2eWindowCalls);
  expect(calls.focus).toBe(0);
  expect(calls.showInactive).toBeGreaterThan(0);
});
