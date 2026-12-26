import { expect, test, windowMatching } from './support/fixtures.mjs';

// Kick channel URLs use the slug, which differs from a username containing `_` or capitals (`MF_G00N` -> `mf-g00n`).
// shell.openExternal is replaced in main, so the link is recorded and never reaches a browser.
test('Open Channel in the user dialog opens the sender channel slug', async ({ app }) => {
  const { electronApp, page } = app;
  await expect(page.locator('.chatPageContainer')).toBeVisible();
  await electronApp.evaluate(({ shell }) => {
    globalThis.__ktOpenedUrls = [];
    shell.openExternal = async (url) => {
      globalThis.__ktOpenedUrls.push(url);
    };
  });

  const openDialog = (sender, moderated = false) => page.evaluate(({ user, moderated }) => window.app.userDialog.open({
    sender: user,
    fetchedUser: { ...user },
    chatroomId: 9001,
    cords: [0, 300],
    userChatroomInfo: moderated ? { is_moderator: true } : undefined,
  }), { user: sender, moderated });
  const openedUrls = () => electronApp.evaluate(() => globalThis.__ktOpenedUrls);

  // Message senders carry Kick's slug; senders looked up only by name may not, so the slug is derived.
  await openDialog({ id: 9201, username: 'sino_tf', slug: 'sino-tf' });
  const dialog = await windowMatching(electronApp, 'user.html');
  await expect(dialog.locator('.userDialogName')).toHaveText('sino_tf');
  await dialog.getByRole('button', { name: 'Open Channel' }).click();
  await expect.poll(openedUrls).toEqual(['https://kick.com/sino-tf']);

  await openDialog({ id: 9202, username: 'MF_G00N' });
  await expect(dialog.locator('.userDialogName')).toHaveText('MF_G00N');
  // No follow date, no months and no logged messages read as plain states, not "N/A" or "0 months".
  await expect(dialog.locator('.userDialogStats')).toContainText('Not following');
  await expect(dialog.locator('.userDialogStats')).toContainText('Not subscribed');
  await expect(dialog.locator('.userDialogMessagesEmpty')).toHaveText('No messages from MF_G00N seen yet.');
  await dialog.getByRole('button', { name: 'Open Channel' }).click();
  await expect.poll(openedUrls).toEqual(['https://kick.com/sino-tf', 'https://kick.com/mf-g00n']);

  // The dialog no longer closes on its own blur, so the close button and Escape must close it. The window itself is
  // kept hidden for reuse, so "closed" means not visible.
  const dialogOpen = () => electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()
    .some((win) => win.webContents.getURL().endsWith('user.html') && win.isVisible()));
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect.poll(dialogOpen).toBe(false);

  await openDialog({ id: 9203, username: 'escape_fan' });
  const reopened = await windowMatching(electronApp, 'user.html');
  await expect(reopened.locator('.userDialogName')).toHaveText('escape_fan');
  // keydown alone: the window closes before a keyup could be delivered.
  await reopened.keyboard.down('Escape');
  await expect.poll(dialogOpen).toBe(false);

  // The actual preload refuses these clicks before changing anything: this isolated profile has no Kick account.
  await page.evaluate(() => localStorage.setItem('chatrooms', JSON.stringify([{ id: 9001, username: 'fixture_room' }])));
  await openDialog({ id: 9204, username: 'fixture_guest' }, true);
  const moderated = await windowMatching(electronApp, 'user.html');
  const controls = moderated.getByRole('group', { name: 'Moderation' });
  for (const name of ['Ban', '5m', 'Unban']) {
    const button = controls.getByRole('button', { name, exact: true });
    await button.click();
    await expect(controls.getByRole('alert')).toHaveText('Sign in to Kick to moderate.');
    await expect(button).toBeEnabled();
  }
});
