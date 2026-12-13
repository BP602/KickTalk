import { expect, test, windowMatching } from './support/fixtures.mjs';

const SEEDED = [
  { id: 2, username: 'zeta_viewer' },
  { id: 1, username: 'Alpha_Viewer' },
  { id: 3, username: 'mid_viewer' },
];

test('muted users list sorts, and unmute fails safely while signed out', async ({ app }) => {
  const { electronApp, page } = app;
  await expect(page.locator('.chatPageContainer')).toBeVisible();

  await page.locator('.titleBarSettingsBtn').click();
  const settings = await windowMatching(electronApp, 'settings.html');
  await expect(settings.locator('.settingsDialogHeader')).toContainText('Settings');

  // The settings window shares the app's localStorage origin. The fixture user is signed out, so the unmute request
  // resolves to null in the preload and never reaches Kick.
  await settings.evaluate((users) => localStorage.setItem('silencedUsers', JSON.stringify({ data: users })), SEEDED);

  await settings.getByRole('button', { name: 'Muted Users', exact: true }).click();
  await expect(settings.getByRole('heading', { name: 'Muted Users' })).toBeVisible();
  const rows = settings.getByRole('listitem');
  await expect(rows.locator('.settingsItemTitle')).toHaveText(['Alpha_Viewer', 'mid_viewer', 'zeta_viewer']);

  await settings.getByRole('button', { name: 'Unmute Alpha_Viewer', exact: true }).click();
  await expect(rows.filter({ hasText: 'Alpha_Viewer' }).getByRole('alert')).toBeVisible();
  await expect(rows.locator('.settingsItemTitle')).toHaveText(['Alpha_Viewer', 'mid_viewer', 'zeta_viewer']);
  await expect(settings.getByRole('button', { name: 'Unmute Alpha_Viewer', exact: true })).toBeEnabled();

  const stored = await settings.evaluate(() => JSON.parse(localStorage.getItem('silencedUsers')).data.map((user) => user.id));
  expect(stored.sort()).toEqual([1, 2, 3]);
});
