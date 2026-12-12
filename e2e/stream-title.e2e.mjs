import path from 'node:path';
import { exposeChatStore, REPO } from '../scripts/lib/isolated-gui-smoke.mjs';
import { expect, test } from './support/fixtures.mjs';

const LONG_TITLE = `${'a very long synthetic stream title that cannot fit in the header '.repeat(4)}END`;
const MEDIUM_TITLE = 'A medium stream title that fits a wide window';

const liveRoom = title => ({
  id: 9201,
  username: 'channel-live',
  slug: 'channel-live',
  displayName: 'channel-live',
  streamerData: {
    id: 9201,
    user_id: 9201,
    user: { id: 9201, username: 'channel-live', profile_pic: null },
    livestream: { session_title: title, viewer_count: 1, created_at: new Date(0).toISOString() },
    subscriber_badges: [],
  },
  isStreamerLive: true,
  userChatroomInfo: {},
  chatroomInfo: {},
  channel7TVEmotes: [],
  emotes: [],
  order: 1,
});

// Seeks the paused scroll animation to a point in its first pass and returns how far the text's edges sit from the
// slot's edges (positive left = text starts inside the slot; positive right = text ends inside the slot).
const edgesAt = (page, progress) => page.evaluate(share => {
  const slot = document.querySelector('.chatStreamerLiveStatusTitle');
  const text = slot.querySelector('.chatStreamerLiveStatusTitleText');
  const [animation] = text.getAnimations();
  animation.pause();
  animation.currentTime = animation.effect.getComputedTiming().duration * share;
  const outer = slot.getBoundingClientRect();
  const inner = text.getBoundingClientRect();
  return { left: Math.round(inner.left - outer.left), right: Math.round(outer.right - inner.right) };
}, progress);

test('a stream title too long for the header scrolls to its end and back; one that fits stays static', async ({ app }) => {
  const { electronApp, page } = app;
  await expect(page.locator('.chatPageContainer')).toBeVisible();
  await exposeChatStore(page, path.join(REPO, 'out'));
  const setTitle = title => page.evaluate(room => {
    window.__fixtureStore.setState({ chatrooms: [room], messages: { [room.id]: [] } });
    return true;
  }, liveRoom(title));

  await setTitle(LONG_TITLE);
  const slot = page.locator('.chatStreamerInfo .chatStreamerLiveStatusTitle');
  await expect(slot).toHaveClass(/chatStreamerLiveStatusTitleScrolling/);
  const animationName = await slot.locator('.chatStreamerLiveStatusTitleText').evaluate(el => el.getAnimations().map(a => a.animationName));
  expect(animationName).toEqual(['streamTitleScroll']);

  // Starts at the first character, and the end of a pass shows the last one: both edges line up with the slot.
  expect(await edgesAt(page, 0)).toMatchObject({ left: 0 });
  const end = await edgesAt(page, 0.9);
  expect(Math.abs(end.right)).toBeLessThanOrEqual(1);

  // A title that fits a wide window stays static; narrowing the window to its minimum width then starts the scroll
  // without a title change.
  const resize = width => electronApp.evaluate(({ BrowserWindow }, w) => {
    const [win] = BrowserWindow.getAllWindows();
    win.setSize(w, win.getSize()[1]);
  }, width);
  await resize(1200);
  await setTitle(MEDIUM_TITLE);
  await expect(slot).not.toHaveClass(/chatStreamerLiveStatusTitleScrolling/);
  await expect(slot).toHaveText(MEDIUM_TITLE);
  expect(await slot.locator('.chatStreamerLiveStatusTitleText').evaluate(el => el.getAnimations().length)).toBe(0);

  await resize(335);
  await expect(slot).toHaveClass(/chatStreamerLiveStatusTitleScrolling/);

  // Reduced motion keeps the long title static behind an ellipsis.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await setTitle(LONG_TITLE);
  await expect(slot).toHaveClass(/chatStreamerLiveStatusTitleScrolling/);
  expect(await slot.evaluate(el => ({
    animations: el.querySelector('.chatStreamerLiveStatusTitleText').getAnimations().length,
    textOverflow: getComputedStyle(el).textOverflow,
  }))).toEqual({ animations: 0, textOverflow: 'ellipsis' });
});
