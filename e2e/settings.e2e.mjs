import { expect, readStore, test, windowMatching } from './support/fixtures.mjs';
import { waitFor } from '../scripts/lib/isolated-gui-smoke.mjs';

const TOGGLE_LABEL = 'Show Tab Images';

test('settings opens and a toggle persists across reload in the isolated store', async ({ app }) => {
  const { electronApp, page, profile } = app;
  await expect(page.locator('.chatPageContainer')).toBeVisible();

  await page.locator('.titleBarSettingsBtn').click();
  const settings = await windowMatching(electronApp, 'settings.html');
  await expect(settings.locator('.settingsDialogHeader')).toContainText('Settings');
  const toggle = settings.locator('.settingSwitchItem', { hasText: TOGGLE_LABEL }).getByRole('switch');
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await waitFor('showTabImages=false written to the isolated store', () => readStore(profile).general?.showTabImages === false);

  await settings.locator('.settingsDialogCloseBtn').click();
  await waitFor('settings window closed', () => settings.isClosed());

  await page.reload();
  await expect(page.locator('.chatPageContainer')).toBeVisible();
  await page.locator('.titleBarSettingsBtn').click();
  const reopened = await windowMatching(electronApp, 'settings.html');
  await expect(reopened.locator('.settingSwitchItem', { hasText: TOGGLE_LABEL }).getByRole('switch')).toHaveAttribute('aria-checked', 'false');
});
