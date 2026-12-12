import path from 'node:path';
import { exposeChatStore, REPO } from '../scripts/lib/isolated-gui-smoke.mjs';
import { expect, test, windowMatching } from './support/fixtures.mjs';

const ROOM_ID = 9401;
const CHANNEL_USER_ID = 77001;

const room = {
  id: ROOM_ID,
  username: 'channel-chatters',
  slug: 'channel-chatters',
  displayName: 'channel-chatters',
  streamerData: {
    id: ROOM_ID,
    user_id: CHANNEL_USER_ID,
    user: { id: CHANNEL_USER_ID, username: 'channel-chatters', profile_pic: null },
    livestream: { id: 7801, session_title: 'Synthetic stream', viewer_count: 50608, created_at: new Date(0).toISOString() },
    subscriber_badges: [],
  },
  isStreamerLive: true,
  userChatroomInfo: {},
  chatroomInfo: {},
  channel7TVEmotes: [],
  emotes: [],
  order: 1,
};
const chatters = [
  { id: 11, username: 'mod_person', identity: { color: '#e5484d', badges: [] } },
  { id: 12, username: 'plain_viewer', identity: { color: '#46a758', badges: [] } },
];

// Replaces the 7TV EventAPI socket opened from here on in the chat window, which collects 7TV presence: it greets,
// records the subscription and answers it with a paint and a badge, then entitlements for one chatter and two people
// who never chatted (one of them twice, for a paint and a badge). The chatter and QuietFan wear the paint; QuietFan
// also the badge.
function stubStvSocket() {
  const RealWebSocket = window.WebSocket;
  window.__stvSent = [];
  const cosmetic = (kind, data) => ({ op: 0, d: { type: 'cosmetic.create', body: { object: { kind, data } } } });
  const paint = cosmetic('PAINT', {
    id: 'paint-1', function: 'LINEAR_GRADIENT', angle: 90, stops: [{ at: 0, color: -16776961 }, { at: 1, color: 16711935 }],
  });
  const badgeSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2 2"><rect width="2" height="2" fill="#29d8f6"/></svg>';
  const badge = cosmetic('BADGE', { id: 'badge-1', tooltip: '7TV Subscriber', url: `data:image/svg+xml,${encodeURIComponent(badgeSvg)}` });
  const kickUser = (id, username, displayName = username, style = {}) => ({
    op: 0,
    d: {
      type: 'entitlement.create',
      body: {
        object: {
          kind: 'BADGE',
          user: { id: `stv-${id}`, style, connections: [{ platform: 'KICK', id: String(id), username, display_name: displayName }] },
        },
      },
    },
  });
  const quietFan = kickUser(31, 'quiet_fan', 'QuietFan', { paint_id: 'paint-1', badge_id: 'badge-1' });
  window.WebSocket = class extends EventTarget {
    constructor(url) {
      if (!String(url).startsWith('wss://events.7tv.io/')) return new RealWebSocket(url);
      super();
      this.url = url;
      setTimeout(() => this.emit({ op: 1, d: { heartbeat_interval: 45000 } }), 0);
    }
    emit(message) {
      this.onmessage?.({ data: JSON.stringify(message) });
    }
    send(data) {
      window.__stvSent.push(JSON.parse(data));
      for (const message of [
        paint,
        badge,
        kickUser(11, 'mod_person', 'mod_person', { paint_id: 'paint-1' }),
        quietFan,
        quietFan,
        kickUser(32, 'another_lurker'),
      ]) {
        setTimeout(() => this.emit(message), 0);
      }
    }
    close() {}
  };
}

// Section building and the 7TV socket protocol are covered by tests/chatterSections.test.js and
// tests/stvChannelPresence.test.jsx; this checks the dialog puts them together in the real window.
test('the chatters dialog shows watching, chatted and 7TV counts with collapsible lists', async ({ app }) => {
  const { electronApp, page } = app;
  await expect(page.locator('.chatPageContainer')).toBeVisible();
  await page.evaluate(stubStvSocket);
  await exposeChatStore(page, path.join(REPO, 'out'));
  await page.evaluate(({ next, list }) => {
    window.__fixtureStore.setState({ chatrooms: [next], messages: { [next.id]: [] }, chatters: { [next.id]: list } });
    return true;
  }, { next: room, list: chatters });

  // The chat window subscribes as soon as it has the channel, before any dialog opens.
  await expect.poll(() => page.evaluate(() => window.__stvSent)).toEqual([
    { op: 35, d: { type: 'entitlement.*', condition: { platform: 'KICK', ctx: 'channel', id: String(CHANNEL_USER_ID) } } },
  ]);

  await page.locator('.chatStreamerInfoActions .chattersBtn').click();
  const dialog = await windowMatching(electronApp, 'chatters.html');

  // Kick refuses the refresh in the harness, so Watching keeps the count the dialog was opened with.
  const stats = dialog.locator('.chattersStats');
  await expect(stats.locator('dd')).toHaveText(['50.6K', '2', '3']);
  await expect(stats.locator('dd').first()).toHaveAttribute('title', '50,608 watching');

  await dialog.getByRole('button', { name: 'Why fewer people chatted than watch' }).click();
  await expect(dialog.locator('.cds--toggletip-content').first()).toContainText('Kick shares how many people watch, not who');

  const chattedToggle = dialog.locator('.chattersSectionToggle', { hasText: 'Chatted' });
  const watchingToggle = dialog.locator('.chattersSectionToggle', { hasText: 'Watching with 7TV' });
  const chattedRows = dialog.locator('#chatters-chatted .chatterListItem');
  const watchingRows = dialog.locator('#chatters-watching .chatterListItem');

  // Chatted starts open; the chatter 7TV also saw carries the 7TV mark.
  await expect(chattedToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(chattedRows).toHaveText([/mod_person\s*7TV/, /plain_viewer/]);
  await expect(chattedRows.nth(1).locator('.chatterListItemStv')).toHaveCount(0);
  // The chatter's 7TV paint replaces their Kick colour; a chatter without one keeps it.
  const gradient = 'linear-gradient(90deg, rgb(255, 0, 0) 0%, rgb(0, 255, 0) 100%)';
  await expect(chattedRows.nth(0).locator('.chatterListItemPaint')).toHaveCSS('background-image', gradient);
  await expect(chattedRows.nth(1).locator('.chatterListItemPaint')).toHaveCount(0);
  await expect(chattedRows.nth(1).locator('.chatterListItemUser > span')).toHaveCSS('color', 'rgb(70, 167, 88)');

  // 7TV starts collapsed and lists everyone the On 7TV stat counts, the chatter included.
  await expect(watchingToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(watchingToggle).toContainText('3');
  await expect(watchingRows).toHaveCount(0);
  await watchingToggle.click();
  await expect(watchingToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(watchingRows).toHaveText([/mod_person/, /QuietFan/, /another_lurker/]);
  await expect(watchingRows.nth(0).locator('.chatterListItemPaint')).toHaveCSS('background-image', gradient);
  await expect(watchingRows.nth(1).locator('.chatterListItemPaint')).toHaveCSS('background-image', gradient);
  await expect(watchingRows.nth(1).locator('img[alt="7TV Subscriber"]')).toBeVisible();
  await expect(watchingRows.nth(2).locator('.chatterListItemPaint, img')).toHaveCount(0);

  // One search filters both lists.
  await dialog.locator('#chatters-search').fill('quiet');
  await expect(chattedToggle).toContainText('0 of 2');
  await expect(dialog.locator('#chatters-chatted')).toHaveText('No matches');
  await expect(watchingRows).toHaveText([/QuietFan/]);
  await expect(watchingToggle).toContainText('1 of 3');

  await dialog.locator('#chatters-search').fill('');
  await chattedToggle.click();
  await expect(chattedRows).toHaveCount(0);
  await expect(watchingRows).toHaveCount(3);

  // Offline, Watching says so instead of showing a number.
  await page.evaluate(() => {
    const [current] = window.__fixtureStore.getState().chatrooms;
    window.__fixtureStore.setState({
      chatrooms: [{ ...current, isStreamerLive: false, streamerData: { ...current.streamerData, livestream: null } }],
    });
    return true;
  });
  await page.locator('.chatStreamerInfoActions .chattersBtn').click();
  await expect(stats.locator('dd').first()).toHaveText('Offline');
  await expect(stats.locator('dd').first()).toHaveAttribute('title', 'The channel is not live');

  // People who chat while the dialog is open are added without reopening it.
  await page.evaluate(() => {
    const state = window.__fixtureStore.getState();
    const [current] = state.chatrooms;
    const next = { id: 13, username: 'new_chatter', identity: { color: '#2f81f7', badges: [] } };
    window.__fixtureStore.setState({ chatters: { [current.id]: [...state.chatters[current.id], next] } });
    return true;
  });
  await expect(stats.locator('dd').nth(1)).toHaveText('3');
  await chattedToggle.click();
  await expect(chattedRows).toHaveText([/mod_person/, /plain_viewer/, /new_chatter/]);

  // Closing and reopening keeps everyone 7TV reported, without subscribing again.
  await dialog.evaluate(() => {
    void window.app.chattersDialog.close();
  });
  await expect.poll(() => electronApp.windows().some((w) => w.url().includes('chatters.html'))).toBe(false);
  await page.locator('.chatStreamerInfoActions .chattersBtn').click();
  const reopened = await windowMatching(electronApp, 'chatters.html');
  await expect(reopened.locator('.chattersStats dd').nth(2)).toHaveText('3');
  await reopened.locator('.chattersSectionToggle', { hasText: 'Watching with 7TV' }).click();
  await expect(reopened.locator('#chatters-watching .chatterListItem')).toHaveText([/mod_person/, /QuietFan/, /another_lurker/]);
  expect(await page.evaluate(() => window.__stvSent.length)).toBe(1);
});
