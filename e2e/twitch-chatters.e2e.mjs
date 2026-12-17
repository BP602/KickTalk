import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { exposeChatStore, REPO } from '../scripts/lib/isolated-gui-smoke.mjs';
import { expect, test, windowMatching } from './support/fixtures.mjs';

const KICK_ID = 9601;
const TWITCH_BROADCASTER = '4601';
const TWITCH_ID = `twitch:${TWITCH_BROADCASTER}`;
const kickRoom = {
  id: KICK_ID,
  platform: 'kick',
  username: 'kick_chatters',
  slug: 'kick_chatters',
  displayName: 'kick_chatters',
  isStreamerLive: true,
  streamerData: {
    user_id: 9602,
    user: { id: 9602, username: 'kick_chatters' },
    livestream: { id: 9603, viewer_count: 21, created_at: new Date(0).toISOString() },
    subscriber_badges: [],
  },
  userChatroomInfo: {},
  channel7TVEmotes: [],
  order: 0,
};
const twitchChannel = { id: TWITCH_BROADCASTER, login: 'twitch_chatters', displayName: 'Twitch Chatters', viewers: 7, live: true };
const twitchRoom = {
  ...twitchChannel,
  id: TWITCH_ID,
  broadcasterId: TWITCH_BROADCASTER,
  username: twitchChannel.login,
  slug: twitchChannel.login,
  platform: 'twitch',
  order: 1,
};

// Keep authentication, channel and cosmetics responses synthetic; notifications still use the real preload/store.
const fakeTwitch = (electronApp) => electronApp.evaluate(({ ipcMain, BrowserWindow }, channel) => {
  const account = { id: '777', login: 'synthetic_account' };
  const status = { configured: true, account: null, pending: false, sessionOnly: false };
  const broadcast = (name, data) => {
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send(`twitch:${name}`, data);
  };
  const setAccount = (next) => {
    status.account = next;
    broadcast('statusChanged', status);
    return status;
  };
  for (const [method, handler] of Object.entries({
    status: () => status,
    login: () => setAccount(account),
    logout: () => setAccount(null),
    resolve: () => channel,
    badges: () => ({}),
    emotes: () => [],
    setRooms: () => {},
  })) {
    ipcMain.removeHandler(`twitch:${method}`);
    ipcMain.handle(`twitch:${method}`, handler);
  }
  globalThis.__pushChattersEvent = (event) => broadcast('event', event);
}, twitchChannel);

const pushChat = (electronApp, id, userId, login, name = login) => electronApp.evaluate((_, event) => {
  globalThis.__pushChattersEvent(event);
}, {
  kind: 'notification',
  type: 'channel.chat.message',
  broadcasterId: TWITCH_BROADCASTER,
  event: {
    message_id: id,
    chatter_user_id: userId,
    chatter_user_login: login,
    chatter_user_name: name,
    message: { text: 'synthetic chat text', fragments: [] },
  },
});

test('one Chatters window follows both providers and clears Twitch on sign-out or room close', async ({ app }) => {
  const { electronApp, page } = app;
  await expect(page.locator('.chatPageContainer')).toBeVisible();
  await fakeTwitch(electronApp);
  await exposeChatStore(page, path.join(REPO, 'out'));
  await page.evaluate(({ kick, twitch }) => {
    window.__fixtureStore.setState({
      chatrooms: [kick, twitch],
      currentChatroomId: kick.id,
      pairs: [{ kickId: kick.id, twitchId: twitch.id, combined: true, target: 'kick' }],
      chatters: { [kick.id]: [{ id: 11, username: 'shared_name', identity: { badges: [] } }] },
    });
    return window.app.twitch.login();
  }, { kick: kickRoom, twitch: twitchRoom });
  await expect.poll(() => page.evaluate(() => window.__fixtureStore.getState().twitchStatus.account?.id)).toBe('777');
  await pushChat(electronApp, 'tw-first', '11', 'shared_name');
  await expect(page.locator('[data-message-id="tw-first"]')).toBeVisible();

  const header = page.locator('#chatPane-main .chatStreamerInfoActions');
  await expect(header.locator('.chattersBtn')).toHaveCount(1);
  const combinedCount = header.getByRole('button', { name: 'Chatters (28 viewers across Kick and Twitch)' });
  await expect(combinedCount.locator('.chattersBtnCount')).toHaveText('28');
  await combinedCount.click();
  const dialog = await windowMatching(electronApp, 'chatters.html');
  const kickRows = dialog.locator('#chatters-chatted .chatterListItem');
  const twitchRows = dialog.locator('#chatters-twitch .chatterListItem');
  const search = dialog.locator('#chatters-search');
  await expect(kickRows).toHaveText([/shared_name/]);
  await expect(twitchRows).toHaveText([/^shared_name/]);
  await twitchRows.first().click();
  const card = await windowMatching(electronApp, 'user.html');
  await expect(card.getByText('synthetic chat text', { exact: true })).toBeVisible();
  await card.close();
  await expect(dialog.getByText('People seen in recent retained Twitch messages, not a viewer list.')).toBeVisible();
  const stats = dialog.locator('.chattersStats');
  const twitchCount = stats.locator('.chattersStat', { hasText: 'Twitch watching' }).locator('dd');
  await expect(stats.locator('.chattersStat', { hasText: 'Kick watching' }).locator('dd')).toHaveAttribute('title', '21 watching');
  await expect(twitchCount).toHaveText('7');

  const setTwitchMetadata = (metadata) => page.evaluate(({ id, metadata }) => {
    const store = window.__fixtureStore;
    store.setState((state) => ({
      chatrooms: state.chatrooms.map((room) => room.id === id ? { ...room, ...metadata } : room),
    }));
  }, { id: TWITCH_ID, metadata });
  await setTwitchMetadata({ viewers: 0 });
  await expect(twitchCount).toHaveText('0');
  await expect(header.getByRole('button', { name: 'Chatters (21 viewers across Kick and Twitch)' })).toBeVisible();
  await setTwitchMetadata({ live: false });
  await expect(twitchCount).toHaveText('Offline');
  await expect(header.getByRole('button', { name: 'Chatters (Kick: 21 viewers)' })).toBeVisible();
  await setTwitchMetadata({ live: true, viewers: null });
  await expect(twitchCount).toHaveText('Unavailable');
  await setTwitchMetadata({ viewers: 7 });
  await expect(combinedCount).toBeVisible();
  await expect(twitchCount).toHaveText('7');

  await search.fill('SHARED_NAME');
  await expect(kickRows).toHaveText([/shared_name/]);
  await expect(twitchRows).toHaveText([/^shared_name/]);
  await search.fill('new');
  await expect(dialog.getByText('No matches', { exact: true })).toHaveCount(2);
  await page.evaluate((id) => window.__fixtureStore.getState().addChatter(id, {
    id: 12, username: 'new_kick', identity: { badges: [] },
  }), KICK_ID);
  await pushChat(electronApp, 'tw-second', '12', 'other_login', 'Twitch New');
  await expect(kickRows).toHaveText([/new_kick/]);
  await expect(twitchRows).toHaveText([/Twitch New\s*@other_login/]);
  await search.fill('other_login');
  await expect(kickRows).toHaveCount(0);
  await expect(twitchRows).toHaveText([/Twitch New/]);
  await search.fill('');
  await expect(kickRows).toHaveText([/shared_name/, /new_kick/]);
  await expect(twitchRows).toHaveText([/^shared_name/, /Twitch New/]);
  const shots = path.join(REPO, '.scratch', 'twitch');
  mkdirSync(shots, { recursive: true });
  await dialog.screenshot({ path: path.join(shots, 'combined-chatters.png') });

  await page.evaluate(() => window.app.twitch.logout());
  await expect(twitchRows).toHaveCount(0);
  await expect(dialog.getByText('Sign in to Twitch to see people chatting.')).toBeVisible();
  await expect(twitchCount).toHaveText('Unavailable');
  await expect(header.getByRole('button', { name: 'Chatters (Kick: 21 viewers)' })).toBeVisible();
  await expect(kickRows).toHaveText([/shared_name/, /new_kick/]);
  await page.evaluate(() => window.app.twitch.login());
  await expect.poll(() => page.evaluate(() => window.__fixtureStore.getState().twitchStatus.account?.id)).toBe('777');
  await expect(dialog.getByText('Nobody has chatted in recent Twitch messages.')).toBeVisible();
  await pushChat(electronApp, 'tw-after-login', '13', 'after_login');
  await expect(twitchRows).toHaveText([/^after_login/]);

  await page.evaluate(({ kickId, twitchId }) => {
    window.__fixtureStore.getState().setPair(kickId, twitchId, false);
  }, { kickId: KICK_ID, twitchId: TWITCH_ID });
  const tabs = page.locator('.chatroomStreamer');
  await tabs.filter({ hasText: 'Twitch Chatters' }).click();
  await header.getByRole('button', { name: 'Chatters (7 viewers)' }).click();
  await expect(stats.locator('dt')).toHaveText(['Watching']);
  await expect(stats.locator('dd')).toHaveText(['7']);
  await expect(kickRows).toHaveCount(0);
  await expect(twitchRows).toHaveText([/^after_login/]);
  expect(electronApp.windows().filter((win) => win.url().includes('chatters.html'))).toEqual([dialog]);

  await tabs.filter({ hasText: 'kick_chatters' }).click();
  await page.evaluate((id) => window.__fixtureStore.getState().removeChatroom(id), TWITCH_ID);
  await expect(dialog.getByText('This Twitch chat is closed.')).toBeVisible();
  await expect(twitchRows).toHaveCount(0);
  await header.getByRole('button', { name: 'Chatters (21 viewers)' }).click();
  await expect(kickRows).toHaveText([/shared_name/, /new_kick/]);
  await expect(dialog.getByRole('button', { name: /^Twitch chatters/ })).toHaveCount(0);
});
