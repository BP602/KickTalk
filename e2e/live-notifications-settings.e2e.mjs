import { expect, readStore, test, windowMatching } from './support/fixtures.mjs';

const rooms = Array.from({ length: 24 }, (_, i) => {
  const id = String(9000 + i);
  return { id, ids: [id, `twitch:${id}`], name: `Fixture streamer ${i + 1} (Kick + Twitch)` };
});

test('enabling Live notifications near the bottom keeps Settings close reachable', async ({ app }) => {
  const { electronApp, page, profile } = app;
  await expect(page.locator('.chatPageContainer')).toBeVisible();
  await page.evaluate((roster) => window.app.settingsDialog.open({ rooms: roster }), rooms);
  const settings = await windowMatching(electronApp, 'settings.html');
  await settings.getByRole('button', { name: 'Live', exact: true }).click();

  const header = settings.locator('.settingsDialogHeader');
  const close = header.getByRole('button', { name: 'Close', exact: true });
  const content = settings.locator('.settingsContent');
  const shellTop = () => header.evaluate((element) => element.getBoundingClientRect().top);
  const initialTop = await shellTop();
  const penultimate = rooms.at(-2);
  const toggle = settings.getByRole('switch', { name: penultimate.name, exact: true });
  const track = settings.locator('.settingSwitchItem').filter({ has: toggle }).locator('.cds--toggle__switch');
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await track.scrollIntoViewIfNeeded();
  expect(await content.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  expect(await shellTop()).toBe(initialTop);

  await track.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await expect.poll(() => readStore(profile).liveNotifications?.streamers).toEqual(penultimate.ids);
  expect(await shellTop()).toBe(initialTop);
  await expect(close).toBeInViewport({ ratio: 1 });

  await expect(toggle).toBeFocused();
  await settings.keyboard.press('Tab');
  const finalRoom = rooms.at(-1);
  const last = settings.getByRole('switch', { name: finalRoom.name, exact: true });
  await expect(last).toBeFocused();
  await settings.keyboard.press('Space');
  await expect(last).toHaveAttribute('aria-checked', 'true');
  await expect.poll(() => readStore(profile).liveNotifications?.streamers).toEqual([...penultimate.ids, ...finalRoom.ids]);
  expect(await shellTop()).toBe(initialTop);
  await expect(close).toBeInViewport({ ratio: 1 });
  await close.click();
  await expect.poll(() => settings.isClosed()).toBe(true);
});
