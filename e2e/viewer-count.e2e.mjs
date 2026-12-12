import path from 'node:path';
import { exposeChatStore, REPO } from '../scripts/lib/isolated-gui-smoke.mjs';
import { expect, test } from './support/fixtures.mjs';

const LIVESTREAM_ID = 7701;

const room = ({ live = true, viewerCount = 50608 } = {}) => ({
  id: 9301,
  username: 'channel-viewers',
  slug: 'channel-viewers',
  displayName: 'channel-viewers',
  streamerData: {
    id: 9301,
    user_id: 9301,
    user: { id: 9301, username: 'channel-viewers', profile_pic: null },
    livestream: live
      ? { id: LIVESTREAM_ID, session_title: 'Synthetic stream', viewer_count: viewerCount, created_at: new Date(0).toISOString() }
      : null,
    subscriber_badges: [],
  },
  isStreamerLive: live,
  userChatroomInfo: {},
  chatroomInfo: {},
  channel7TVEmotes: [],
  emotes: [],
  order: 1,
});

// The refresh itself (response handling, hidden counts, failures, visibility) is covered by tests/viewerCount.test.jsx
// and tests/livestreamViewers.test.js. Here the harness cancels every request to Kick, so the spec checks the app asks
// current-viewers for the livestream, keeps the channel-info count when that fails, and where the count sits.
test('the live viewer count sits beside the chatters icon and asks Kick for the livestream’s count', async ({ app }) => {
  const { electronApp, page } = app;
  // The entry's guard cancels the request; recording the cancellation does not replace the guard.
  await electronApp.evaluate(({ session }) => {
    globalThis.__viewerRequests = [];
    session.defaultSession.webRequest.onErrorOccurred(
      { urls: ['https://kick.com/current-viewers*'] },
      details => globalThis.__viewerRequests.push(details.url),
    );
  });
  const requestedIds = () => electronApp.evaluate(() => globalThis.__viewerRequests)
    .then(urls => urls.map(url => new URL(url).searchParams.getAll('ids[]')));

  await expect(page.locator('.chatPageContainer')).toBeVisible();
  await exposeChatStore(page, path.join(REPO, 'out'));
  const setRoom = options => page.evaluate(next => {
    window.__fixtureStore.setState({ chatrooms: [next], messages: { [next.id]: [] } });
    return true;
  }, room(options));

  await setRoom();
  await expect.poll(requestedIds).toEqual([[String(LIVESTREAM_ID)]]);
  const count = page.locator('.chatStreamerInfoActions .chatViewerCount');
  await expect(count).toHaveText('50.6K50,608 viewers');
  await expect(count).toHaveAttribute('title', '50,608 viewers');

  // Directly left of the chatters icon, vertically centred with it, and clear of the title even at the minimum width.
  const layout = () => page.evaluate(() => {
    const box = selector => document.querySelector(selector).getBoundingClientRect();
    const countBox = box('.chatStreamerInfoActions .chatViewerCount');
    const chatters = box('.chatStreamerInfoActions .chattersBtn');
    const title = box('.chatStreamerLiveStatus');
    return {
      gap: chatters.left - countBox.right,
      centreOffset: Math.abs((countBox.top + countBox.bottom) / 2 - (chatters.top + chatters.bottom) / 2),
      overlapsTitle: countBox.left < title.right - 0.5,
      // Carbon wraps the icon button in its tooltip container.
      nextSibling: Boolean(document.querySelector('.chatStreamerInfoActions .chatViewerCount').nextElementSibling?.querySelector('.chattersBtn')),
    };
  });
  for (const width of [480, 335]) {
    await electronApp.evaluate(({ BrowserWindow }, w) => {
      const [win] = BrowserWindow.getAllWindows();
      win.setSize(w, win.getSize()[1]);
    }, width);
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeLessThanOrEqual(width);
    const { gap, centreOffset, overlapsTitle, nextSibling } = await layout();
    expect(nextSibling).toBe(true);
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThanOrEqual(2);
    expect(centreOffset).toBeLessThanOrEqual(2);
    expect(overlapsTitle).toBe(false);
  }

  // Becoming visible again refreshes at once.
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect.poll(async () => (await requestedIds()).length).toBe(2);

  // Offline: no count, and becoming visible asks for nothing.
  await setRoom({ live: false });
  await expect(count).toHaveCount(0);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForTimeout(1000);
  expect(await requestedIds()).toHaveLength(2);
});
