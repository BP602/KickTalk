import { expect, readStore, test, windowMatching } from './support/fixtures.mjs';
import { waitFor } from '../scripts/lib/isolated-gui-smoke.mjs';

const TOGGLE_LABEL = 'Show Tab Images';

test('tab images and theme persist across reload in the isolated store', async ({ app }) => {
  const { electronApp, page, profile } = app;
  await expect(page.locator('.chatPageContainer')).toBeVisible();

  await page.locator('.titleBarSettingsBtn').click();
  const settings = await windowMatching(electronApp, 'settings.html');
  await expect(settings.locator('.settingsDialogHeader')).toContainText('Settings');
  await settings.getByRole('button', { name: 'Tabs', exact: true }).click();
  const toggle = settings.getByRole('switch', { name: TOGGLE_LABEL });
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await toggle.press('Space');
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await waitFor('showTabImages=false written to the isolated store', () => readStore(profile).general?.showTabImages === false);
  await settings.getByRole('button', { name: 'General', exact: true }).click();
  const theme = settings.getByRole('combobox', { name: 'Theme' });
  await theme.press('ArrowDown');
  await expect(settings.getByRole('option', { name: 'Blue' })).toBeVisible();
  await settings.getByRole('option', { name: 'Blue' }).click();
  await expect(theme).toContainText('Blue');
  await expect(settings.locator('html')).toHaveAttribute('data-theme', 'blue');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'blue');
  await waitFor('theme stored as blue', () => readStore(profile).customTheme?.current === 'blue');

  await settings.locator('.settingsDialogCloseBtn').click();
  await waitFor('settings window closed', () => settings.isClosed());

  await page.reload();
  await expect(page.locator('.chatPageContainer')).toBeVisible();
  await page.locator('.titleBarSettingsBtn').click();
  const reopened = await windowMatching(electronApp, 'settings.html');
  await expect(reopened.getByRole('combobox', { name: 'Theme' })).toContainText('Blue');
  await expect(reopened.locator('html')).toHaveAttribute('data-theme', 'blue');

  const selector = reopened.getByRole('combobox', { name: 'Theme' });
  const title = page.locator('.titleBarBrand');
  const originalFont = await title.evaluate(element => getComputedStyle(element).fontFamily);
  await selector.press('ArrowDown');
  await reopened.getByRole('option', { name: 'Cobalt Phosphor' }).click();
  await waitFor('cobalt skin persisted', () => readStore(profile).customTheme?.current === 'cobalt');
  await expect(title).not.toHaveCSS('font-family', originalFont);
  await page.reload();
  await expect(page.locator('.chatroomsEmptyState')).toHaveCSS('background-image', /url\(/);

  await selector.press('ArrowDown');
  await reopened.getByRole('option', { name: 'Swiss Modernist' }).click();
  await waitFor('Swiss Modernist persisted', () => readStore(profile).customTheme?.current === 'swiss');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'swiss');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'swiss');

  await selector.press('ArrowDown');
  await reopened.getByRole('option', { name: 'Console' }).click();
  await waitFor('console theme persisted', () => readStore(profile).customTheme?.current === 'console');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'console');
  await expect(page.locator('.consoleStatusBar')).toBeVisible();
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'console');
  await expect(page.locator('.consoleStatusBar')).toBeVisible();
  await expect(page.locator('.emptyAddRoom')).toBeVisible();

  await selector.press('ArrowDown');
  await reopened.getByRole('option', { name: 'Liquid Glass' }).click();
  await waitFor('liquid glass theme persisted', () => readStore(profile).customTheme?.current === 'liquid-glass');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'liquid-glass');
  await expect(page.locator('.lgSidebarHeader')).toBeVisible();
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'liquid-glass');
  await expect(page.locator('.lgSidebarHeader')).toBeVisible();
  await expect(page.locator('.emptyAddRoom')).toBeVisible();

  await selector.press('ArrowDown');
  await reopened.getByRole('option', { name: 'Default' }).click();
  await expect(title).toHaveCSS('font-family', originalFont);
  await expect(page.locator('.chatroomsEmptyState')).toHaveCSS('background-image', 'none');
  await expect(page.locator('html')).not.toHaveAttribute('data-theme', 'liquid-glass');
  await reopened.getByRole('button', { name: 'Tabs', exact: true }).click();
  await expect(reopened.getByRole('switch', { name: TOGGLE_LABEL })).toHaveAttribute('aria-checked', 'false');
});
