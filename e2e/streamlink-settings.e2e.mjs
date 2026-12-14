import { expect, readStore, test, windowMatching } from './support/fixtures.mjs';
import { waitFor } from '../scripts/lib/isolated-gui-smoke.mjs';

// The availability probe is answered in main, so the result does not depend on a Streamlink install on the host.
test('Kick and Twitch low latency are separate Streamlink switches, both on by default', async ({ app }) => {
  const { electronApp, page, profile } = app;
  await expect(page.locator('.chatPageContainer')).toBeVisible();
  await electronApp.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('streamlink:checkAvailable');
    ipcMain.handle('streamlink:checkAvailable', () => ({ available: true, path: '/synthetic/streamlink' }));
  });
  const saved = await page.evaluate(() => window.app.store.get('streamlink'));
  expect(saved).toMatchObject({ kickLowLatency: true, twitchLowLatency: true });
  await page.evaluate((streamlink) => window.app.store.set('streamlink', { ...streamlink, enabled: true }), saved);

  await page.locator('.titleBarSettingsBtn').click();
  const settings = await windowMatching(electronApp, 'settings.html');
  await settings.getByRole('button', { name: 'External Players', exact: true }).click();
  const kick = settings.getByRole('switch', { name: 'Kick Low Latency' });
  const twitch = settings.getByRole('switch', { name: 'Twitch Low Latency' });
  await expect(kick).toHaveAttribute('aria-checked', 'true');
  await expect(twitch).toHaveAttribute('aria-checked', 'true');
  await expect(twitch).toBeEnabled();
  // Turbo goes through Streamlink's own config; the row only points at its guide (not clicked: it opens a browser).
  await expect(settings.getByRole('button', { name: 'Open Streamlink Guide' })).toBeVisible();

  await twitch.press('Space');
  await expect(twitch).toHaveAttribute('aria-checked', 'false');
  await waitFor('twitchLowLatency=false written to the isolated store', () => readStore(profile).streamlink?.twitchLowLatency === false);
  expect(readStore(profile).streamlink?.kickLowLatency).toBe(true);
});
