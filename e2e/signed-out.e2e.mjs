import { expect, test } from './support/fixtures.mjs';

test('a signed-out launch shows no saved-account data', async ({ app }) => {
  const { page } = app;
  await expect(page.locator('.chatPageContainer')).toBeVisible();
  await expect(page.locator('.titleBarSignInBtn')).toBeVisible();
  await expect(page.locator('.titleBarUsername')).toHaveCount(0);
  await expect(page.locator('.chatroomStreamer')).toHaveCount(0);
});
