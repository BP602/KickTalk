import path from 'node:path';
import { exposeChatStore, REPO } from '../scripts/lib/isolated-gui-smoke.mjs';
import { expect, test } from './support/fixtures.mjs';

const ROOM = {
  id: 9001,
  username: 'channel-one',
  slug: 'channel-one',
  displayName: 'channel-one',
  streamerData: {
    id: 9001,
    user_id: 9001,
    user: { id: 9001, username: 'channel-one', profile_pic: null },
    livestream: null,
    subscriber_badges: [],
  },
  isStreamerLive: false,
  userChatroomInfo: {},
  chatroomInfo: {},
  channel7TVEmotes: [],
  emotes: [],
  order: 1,
};

const message = (id, content) => ({
  id: `synthetic-${id}`,
  type: 'message',
  content,
  sender: { id: 9101, username: 'viewer-a', slug: 'viewer-a', identity: { color: '#4a8', badges: [] } },
  metadata: {},
  created_at: new Date(0).toISOString(),
  is_old: false,
});

// The first added chatroom becomes the active tab, so this spec does not click the tab.
test('a synthetic chatroom added through the store renders its tab and messages', async ({ app }) => {
  const { page } = app;
  await expect(page.locator('.chatPageContainer')).toBeVisible();
  await exposeChatStore(page, path.join(REPO, 'out'));

  await page.evaluate(({ room, messages }) => {
    window.__fixtureStore.setState({ chatrooms: [room], messages: { [room.id]: [] } });
    for (const msg of messages) window.__fixtureStore.getState().addMessage(room.id, msg);
    return true;
  }, {
    room: ROOM,
    messages: [message(1, 'first synthetic line'), message(2, 'second synthetic line')],
  });

  const tab = page.locator('.chatroomStreamer', { hasText: 'channel-one' });
  await expect(tab).toBeVisible();
  await expect(tab).toHaveClass(/chatroomStreamerActive/);

  const body = page.locator('.chatBody');
  await expect(body.locator('.chatMessageUsername', { hasText: 'viewer-a' })).toHaveCount(2);
  await expect(body.locator('.chatMessageContent', { hasText: 'first synthetic line' })).toBeVisible();
  await expect(body.locator('.chatMessageContent', { hasText: 'second synthetic line' })).toBeVisible();
});
