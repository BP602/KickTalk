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

// Pauses the title animation at its rest at the start or at the end and returns how far the glyphs sit from the slot's
// edges (positive = inside the slot), the width of the slot's edge fade, and the share of the cycle spent resting at
// the start.
const restAt = (page, which) => page.evaluate(rest => {
  const slot = document.querySelector('.chatStreamerLiveStatusTitle');
  const text = slot.querySelector('.chatStreamerLiveStatusTitleText');
  const [animation] = text.getAnimations();
  const offsets = animation.effect.getKeyframes().map(frame => frame.offset);
  const share = rest === 'start' ? offsets[1] / 2 : (offsets[2] + offsets[3]) / 2;
  animation.pause();
  animation.currentTime = animation.effect.getComputedTiming().duration * share;
  const range = document.createRange();
  range.selectNodeContents(text);
  const glyphs = range.getBoundingClientRect();
  const outer = slot.getBoundingClientRect();
  return {
    left: Math.round(glyphs.left - outer.left),
    right: Math.round(outer.right - glyphs.right),
    fade: parseFloat(getComputedStyle(slot).getPropertyValue('--stream-title-fade')),
    startRestShare: offsets[1],
  };
}, which);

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
  expect(await slot.evaluate(el => getComputedStyle(el).maskImage)).toContain('linear-gradient');

  // A fresh title is resting at its start; hovering the header skips straight to the glide.
  const restPhase = () => slot.locator('.chatStreamerLiveStatusTitleText').evaluate(el => {
    const [animation] = el.getAnimations();
    const { duration } = animation.effect.getComputedTiming();
    return { intoCycle: (animation.currentTime % duration) / duration, restEnd: animation.effect.getKeyframes()[1].offset };
  });
  const before = await restPhase();
  expect(before.intoCycle).toBeLessThan(before.restEnd);
  await page.hover('.chatStreamerInfo .streamerName');
  const hovered = await restPhase();
  expect(hovered.intoCycle).toBeGreaterThanOrEqual(hovered.restEnd);
  await page.mouse.move(5, 500);

  // Mostly still: it rests at its start for most of the cycle. At that rest the first character sits just clear of
  // the left fade while the rest runs out under the right one; at the end rest the last character sits just clear of
  // the right fade.
  const start = await restAt(page, 'start');
  expect(start.fade).toBeGreaterThan(0);
  expect(start.startRestShare).toBeGreaterThan(0.5);
  expect(Math.abs(start.left - start.fade)).toBeLessThanOrEqual(1);
  expect(start.right).toBeLessThan(0);
  const end = await restAt(page, 'end');
  expect(Math.abs(end.right - end.fade)).toBeLessThanOrEqual(1);
  expect(end.left).toBeLessThan(0);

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
    maskImage: getComputedStyle(el).maskImage,
  }))).toEqual({ animations: 0, textOverflow: 'ellipsis', maskImage: 'none' });
});
