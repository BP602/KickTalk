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

// Replaces the 7TV EventAPI socket in the chatters window only: it greets, records the subscription and answers it
// with entitlements for one chatter and two people who never chatted (one of them twice, as 7TV repeats presence).
function stubStvSocket() {
  if (!location.pathname.endsWith('chatters.html')) return;
  const RealWebSocket = window.WebSocket;
  window.__stvSent = [];
  const kickUser = (id, username, displayName = username) => ({
    op: 0,
    d: {
      type: 'entitlement.create',
      body: {
        object: {
          kind: 'BADGE',
          user: { id: `stv-${id}`, connections: [{ platform: 'KICK', id: String(id), username, display_name: displayName }] },
        },
      },
    },
  });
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
        kickUser(11, 'mod_person'),
        kickUser(31, 'quiet_fan', 'QuietFan'),
        kickUser(31, 'quiet_fan', 'QuietFan'),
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
  await electronApp.context().addInitScript(stubStvSocket);
  await expect(page.locator('.chatPageContainer')).toBeVisible();
  await exposeChatStore(page, path.join(REPO, 'out'));
  await page.evaluate(({ next, list }) => {
    window.__fixtureStore.setState({ chatrooms: [next], messages: { [next.id]: [] }, chatters: { [next.id]: list } });
    return true;
  }, { next: room, list: chatters });

  await page.locator('.chatStreamerInfoActions .chattersBtn').click();
  const dialog = await windowMatching(electronApp, 'chatters.html');

  await expect.poll(() => dialog.evaluate(() => window.__stvSent)).toEqual([
    { op: 35, d: { type: 'entitlement.*', condition: { platform: 'KICK', ctx: 'channel', id: String(CHANNEL_USER_ID) } } },
  ]);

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

  // Chatted starts open; the chatter 7TV also saw is listed once, with the 7TV mark.
  await expect(chattedToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(chattedRows).toHaveText([/mod_person\s*7TV/, /plain_viewer/]);
  await expect(chattedRows.nth(1).locator('.chatterListItemStv')).toHaveCount(0);

  // 7TV starts collapsed and lists only the people who did not chat.
  await expect(watchingToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(watchingToggle).toContainText('2');
  await expect(watchingRows).toHaveCount(0);
  await watchingToggle.click();
  await expect(watchingToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(watchingRows).toHaveText([/QuietFan/, /another_lurker/]);

  // One search filters both lists.
  await dialog.locator('#chatters-search').fill('quiet');
  await expect(chattedToggle).toContainText('0 of 2');
  await expect(dialog.locator('#chatters-chatted')).toHaveText('No matches');
  await expect(watchingRows).toHaveText([/QuietFan/]);
  await expect(watchingToggle).toContainText('1 of 2');

  await dialog.locator('#chatters-search').fill('');
  await chattedToggle.click();
  await expect(chattedRows).toHaveCount(0);
  await expect(watchingRows).toHaveCount(2);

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
});
