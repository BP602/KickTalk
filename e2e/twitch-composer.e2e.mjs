import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { exposeChatStore, REPO, startMediaServer } from '../scripts/lib/isolated-gui-smoke.mjs';
import { expect, test } from './support/fixtures.mjs';

// Synthetic Twitch composer: faked twitch:* IPC and a loopback 7TV API, no Twitch or 7TV traffic. 7TV images cannot
// load offline, so 7TV emotes show their fallback placeholder in the screenshots.
const TWITCH_BROADCASTER = '4701';
const TWITCH_ID = `twitch:${TWITCH_BROADCASTER}`;
const twitchChannel = { id: TWITCH_BROADCASTER, login: 'twitch_composer', displayName: 'TwitchComposer', viewers: 3, live: true };
const twitchRoom = {
  ...twitchChannel,
  id: TWITCH_ID,
  broadcasterId: TWITCH_BROADCASTER,
  username: twitchChannel.login,
  slug: twitchChannel.login,
  platform: 'twitch',
  order: 0,
};
const swatch = (color) => `data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="56" height="56"><rect width="56" height="56" rx="12" fill="${color}"/></svg>`,
)}`;
const PALETTE = ['#9146ff', '#ff6ec7', '#53fc18', '#ffb000', '#00c2ff'];
// Enough emotes that the drawer must scroll and page in more than one batch.
const EMOTES = [
  { id: '1', name: 'Kappa', url: swatch(PALETTE[0]) },
  { id: '2', name: 'KappaPride', url: swatch(PALETTE[1]) },
  { id: '3', name: 'PogChamp', url: swatch(PALETTE[2]) },
  ...Array.from({ length: 147 }, (_, i) => ({
    id: String(i + 4),
    name: `Synthetic${String(i + 1).padStart(3, '0')}`,
    url: swatch(PALETTE[i % PALETTE.length]),
  })),
];
// 7TV v3 API shapes: the global set and the channel set linked to the Twitch account.
const stvEmote = (id, name, flags = 0) => ({
  id,
  name,
  flags,
  timestamp: 0,
  data: { name, owner: null, host: { url: `//cdn.7tv.app/emote/${id}`, files: [{ name: '1x.webp', width: 32, height: 32 }] } },
});
const STV_RESPONSES = {
  [`https://7tv.io/v3/emote-sets/global`]: {
    id: 'synthetic-global',
    name: 'Synthetic Global',
    emotes: [stvEmote('01SYNTHETICCLAP', 'Clap'), stvEmote('01SYNTHETICRAIN', 'RainTime', 1)],
  },
  [`https://7tv.io/v3/users/twitch/${TWITCH_BROADCASTER}`]: {
    user: { id: 'synthetic-stv-user' },
    emote_set: { id: 'synthetic-channel', name: 'Synthetic Channel', emotes: [stvEmote('01SYNTHETICCHAN', 'ChannelPog')] },
  },
};

const fakeTwitch = (electronApp) => electronApp.evaluate(({ ipcMain, BrowserWindow }, { channel, emotes }) => {
  const account = { id: '777', login: 'synthetic_account' };
  const status = { configured: true, account: null, pending: false, sessionOnly: false };
  const sends = [];
  const emoteAssets = { emotes, roomIds: [] };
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
    emotes: (_event, broadcasterId) => {
      emoteAssets.roomIds.push(broadcasterId);
      if (!emoteAssets.emotes) throw new Error('Synthetic native emote failure');
      return emoteAssets.emotes;
    },
    history: () => ({ ok: false, reason: 'disabled' }),
    setRooms: () => {},
    send: (_event, payload) => {
      sends.push(payload.text);
      const queued = globalThis.__twitchComposerSendResults.shift();
      if (queued) return queued;
      return { ok: true, messageId: `sent-${sends.length}` };
    },
  })) {
    ipcMain.removeHandler(`twitch:${method}`);
    ipcMain.handle(`twitch:${method}`, (event, ...args) => handler(event, ...args));
  }
  globalThis.__twitchComposerSends = sends;
  globalThis.__twitchComposerSendResults = [];
  globalThis.__twitchComposerEmoteAssets = emoteAssets;
  globalThis.__pushTwitchEvent = (event) => broadcast('event', event);
}, { channel: twitchChannel, emotes: EMOTES });

const pushChat = (electronApp, id, user, text) => electronApp.evaluate((_, event) => {
  globalThis.__pushTwitchEvent(event);
}, {
  kind: 'notification',
  type: 'channel.chat.message',
  broadcasterId: TWITCH_BROADCASTER,
  event: {
    message_id: id,
    chatter_user_id: user.id,
    chatter_user_login: user.login,
    chatter_user_name: user.name,
    message: { text, fragments: [{ type: 'text', text }] },
  },
});

const sends = (electronApp) => electronApp.evaluate(() => [...globalThis.__twitchComposerSends]);

test('the Twitch composer scrolls its emote drawer, completes, suggests and recalls sent messages', async ({ app }) => {
  const { electronApp, page } = app;
  const shots = path.join(REPO, '.scratch', 'twitch-composer');
  mkdirSync(shots, { recursive: true });
  await expect(page.locator('.chatPageContainer')).toBeVisible();
  await fakeTwitch(electronApp);
  const stvPaths = Object.keys(STV_RESPONSES).map((url) => new URL(url).pathname);
  const stvResponses = { ...STV_RESPONSES };
  const stv = await startMediaServer(0, (request, response) => {
    const body = stvResponses[`https://7tv.io${request.url}`];
    response
      .writeHead(body === null ? 503 : body ? 200 : 404, { 'content-type': 'application/json', 'access-control-allow-origin': '*' })
      .end(JSON.stringify(body ?? {}));
  });
  stv.unref();
  await electronApp.evaluate((_electron, { urls, port, paths }) => {
    urls.forEach((url, index) => globalThis.__ktE2eLoopbackRedirects.set(url, `http://127.0.0.1:${port}${paths[index]}`));
  }, { urls: Object.keys(STV_RESPONSES), port: stv.address().port, paths: stvPaths });
  await exposeChatStore(page, path.join(REPO, 'out'));
  await page.evaluate((twitch) => {
    window.__fixtureStore.setState({ chatrooms: [twitch], currentChatroomId: twitch.id, pairs: [] });
  }, twitchRoom);
  const openHeaderMenu = () => page.locator('.twitchStreamerInfo .chatStreamerLiveStatus').click({ button: 'right' });
  await openHeaderMenu();
  const refreshAction = page.getByRole('menuitem', { name: /^Refresh.*Emotes$/ });
  await expect(refreshAction).toHaveText(['Refresh Emotes']);
  await expect(refreshAction).toBeDisabled();
  await page.keyboard.press('Escape');
  await page.evaluate(() => window.app.twitch.login());
  await expect.poll(() => page.evaluate(() => window.__fixtureStore.getState().twitchStatus.account?.id)).toBe('777');
  // Sign-in loads the room's 7TV global and channel sets by Twitch account through the real 7TV client.
  await expect.poll(() => page.evaluate((id) =>
    window.__fixtureStore.getState().twitchStvEmotes[id]?.map((set) => `${set.type}:${set.emotes.map((e) => e.name)}`), TWITCH_ID))
    .toEqual(['global:Clap,RainTime', 'channel:ChannelPog']);
  await expect(page.locator('.loaderContainer')).toHaveCSS('opacity', '0');

  const field = page.getByRole('textbox', { name: 'Twitch message' });
  await expect(field).toBeEnabled();

  // Drawer: every Twitch emote is reachable by scrolling, and 7TV sets follow in their own section.
  await page.getByRole('button', { name: 'Emotes' }).click();
  const drawer = page.locator('.twitchEmoteDialog');
  const body = drawer.locator('.dialogBody');
  await expect(drawer.locator('.dialogRowHead > span')).toHaveText(['Twitch', 'Synthetic Global', 'Synthetic Channel']);
  await expect(drawer.getByRole('button', { name: 'Kappa', exact: true })).toBeVisible();
  await page.screenshot({ path: path.join(shots, 'drawer.png') });
  expect(await body.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);
  // Each section pages in when its own end scrolls into view.
  await expect.poll(() => body.evaluate((node) => {
    node.querySelector('.dialogBodySection:first-child .loadMoreTrigger')?.scrollIntoView({ block: 'end' });
    return node.querySelectorAll('.dialogBodySection:first-child .emoteItem').length;
  })).toBe(EMOTES.length);
  await body.evaluate((node) => { node.scrollTop = node.scrollHeight; });
  await expect(drawer.getByRole('button', { name: 'Clap' })).toBeInViewport();
  await page.screenshot({ path: path.join(shots, 'drawer-scrolled.png') });
  await drawer.getByRole('button', { name: 'Clap' }).click();
  await expect(field).toHaveValue('Clap ');
  await expect(drawer).toHaveCount(0);

  // Clicking outside the drawer and its button closes it.
  await page.getByRole('button', { name: 'Emotes' }).click();
  await expect(drawer).toBeVisible();
  await field.click();
  await expect(drawer).toHaveCount(0);

  // `:` suggestions: exact match first, arrows move, Enter inserts without sending.
  await field.fill('');
  await field.pressSequentially('hey :Kap');
  const options = page.getByRole('option');
  await expect(options.locator('.inputSuggestionInfo > span')).toHaveText(['Kappa', 'KappaPride']);
  await expect(options.first()).toHaveAttribute('aria-selected', 'true');
  await page.screenshot({ path: path.join(shots, 'suggestions.png') });
  await field.press('ArrowDown');
  await expect(options.nth(1)).toHaveAttribute('aria-selected', 'true');
  await field.press('ArrowUp');
  await field.press('Enter');
  await expect(field).toHaveValue('hey Kappa ');
  await expect(options).toHaveCount(0);
  await field.pressSequentially(':cla');
  await expect(options.locator('.emoteTags')).toHaveText(['GLOBAL7TV']);
  await field.press('Tab');
  await expect(field).toHaveValue('hey Kappa Clap ');
  expect(await sends(electronApp)).toEqual([]);

  // Tab completion cycles through matching names; Shift+Tab goes back.
  await field.fill('hi kap');
  await field.press('Tab');
  await expect(field).toHaveValue('hi Kappa ');
  await field.press('Tab');
  await expect(field).toHaveValue('hi KappaPride ');
  await field.press('Shift+Tab');
  await expect(field).toHaveValue('hi Kappa ');

  // Sent-message recall: ArrowUp steps back, stops at the oldest, ArrowDown returns to the unsent draft.
  await field.fill('first message');
  await field.press('Enter');
  await expect(field).toHaveValue('');
  await field.fill('second message');
  await field.press('Enter');
  await expect(field).toHaveValue('');
  expect(await sends(electronApp)).toEqual(['first message', 'second message']);
  await field.fill('unsent draft');
  await field.press('ArrowUp');
  await expect(field).toHaveValue('second message');
  await field.press('ArrowUp');
  await expect(field).toHaveValue('first message');
  await field.press('ArrowUp');
  await expect(field).toHaveValue('first message');
  await field.press('ArrowDown');
  await expect(field).toHaveValue('second message');
  await field.press('ArrowDown');
  await expect(field).toHaveValue('unsent draft');

  // `@` suggestions come from Twitch chatters seen in the room.
  await pushChat(electronApp, 'chat-alice', { id: '501', login: 'alice_tw', name: 'Alice' }, 'hello Clap RainTime ChannelPog there');
  await field.fill('');
  await field.pressSequentially('hi @ali');
  await expect(options.locator('.inputSuggestionInfo > span')).toHaveText(['Alice']);
  await field.press('Enter');
  await expect(field).toHaveValue('hi @alice_tw ');

  // 7TV global and channel names in Twitch messages render as emotes; the zero-width one overlays the emote before it.
  const row = page.locator('.chatMessageContent').filter({ hasText: 'hello' });
  await expect(row.locator('.chatroomEmoteWrapper')).toHaveCount(2);
  await expect(row.locator('.zeroWidthEmote')).toHaveCount(1);
  await expect(row.locator('img[alt="ChannelPog"]')).toHaveCount(1);
  await expect(row).toContainText('hello');
  await expect(row).toContainText('there');
  await page.screenshot({ path: path.join(shots, 'message.png') });

  // Refreshes use the selected room; the existing editor sees the new lists without a tab change or losing its draft.
  const refresh = async () => {
    await openHeaderMenu();
    await refreshAction.click();
  };
  await electronApp.evaluate((_, emote) => {
    globalThis.__twitchComposerEmoteAssets.emotes = [emote];
  }, { id: '201', name: 'RefreshedTwitch', url: swatch(PALETTE[0]) });
  const channelUrl = `https://7tv.io/v3/users/twitch/${TWITCH_BROADCASTER}`;
  stvResponses[channelUrl] = {
    ...stvResponses[channelUrl],
    emote_set: { ...stvResponses[channelUrl].emote_set, emotes: [stvEmote('01SYNTHETICNEW', 'RefreshedChannel')] },
  };
  await refresh();
  await expect(page.locator('.chatBody .systemMessage[role="status"]')).toHaveText(['Twitch emotes refreshed.']);
  await expect(field).toHaveValue('hi @alice_tw ');
  await page.getByRole('button', { name: 'Emotes', exact: true }).click();
  await expect(drawer.getByRole('button', { name: 'RefreshedTwitch', exact: true })).toBeVisible();
  await expect(drawer.getByRole('button', { name: 'RefreshedChannel', exact: true })).toBeVisible();
  await expect(drawer.getByRole('button', { name: 'Kappa', exact: true })).toHaveCount(0);
  await expect(drawer.getByRole('button', { name: 'ChannelPog', exact: true })).toHaveCount(0);
  expect(await electronApp.evaluate(() => globalThis.__twitchComposerEmoteAssets.roomIds))
    .toEqual([TWITCH_BROADCASTER, TWITCH_BROADCASTER]);

  await field.click();
  await field.fill('');
  await field.pressSequentially(':ref');
  await expect(options.locator('.inputSuggestionInfo > span')).toHaveText(['RefreshedChannel', 'RefreshedTwitch']);

  // Report only the failed source and keep its last working entries. The successful sibling still updates.
  await electronApp.evaluate((_, emote) => {
    globalThis.__twitchComposerEmoteAssets.emotes = [emote];
  }, { id: '202', name: 'SecondTwitchRefresh', url: swatch(PALETTE[0]) });
  stvResponses[channelUrl] = null;
  await refresh();
  await expect(page.locator('.chatBody .systemMessage[role="status"]'))
    .toHaveText(['Twitch emotes refreshed.', 'Couldn’t refresh Twitch 7TV emotes.']);
  await page.getByRole('button', { name: 'Emotes', exact: true }).click();
  await expect(drawer.getByRole('button', { name: 'SecondTwitchRefresh', exact: true })).toBeVisible();
  await expect(drawer.getByRole('button', { name: 'RefreshedChannel', exact: true })).toBeVisible();
  stv.close();

  // A content rejection should be corrected, not resent with one click.
  await field.click();
  const previous = await sends(electronApp);
  await electronApp.evaluate(() => globalThis.__twitchComposerSendResults.push({ ok: false, reason: 'msg_duplicate' }));
  await field.fill('same words');
  await field.press('Enter');
  const failed = page.locator('.twitchMessageItem.failed');
  await expect(failed).toHaveCount(1);
  await expect(failed.getByRole('button', { name: 'Retry sending message' })).toHaveCount(0);
  await expect(failed.getByRole('button', { name: 'Copy message' })).toBeVisible();

  // A newer draft typed meanwhile is set aside while the rejected text is edited.
  await field.fill('newer draft');
  await failed.getByRole('button', { name: 'Edit message' }).click();
  await expect(field).toHaveValue('same words');
  await expect(field).toBeFocused();
  await expect(page.getByRole('button', { name: 'Cancel edit' })).toBeVisible();
  await page.screenshot({ path: path.join(REPO, '.scratch', 'twitch-rejection', 'edit.png'), animations: 'disabled' });
  expect(await sends(electronApp)).toEqual([...previous, 'same words']);

  // An unchanged correction does not send; a changed one does and replaces the failed row.
  await field.press('Enter');
  await expect(page.locator('.twitchInputError')).toContainText('Change the message');
  expect(await sends(electronApp)).toEqual([...previous, 'same words']);
  await field.fill('changed words');
  await field.press('Enter');
  await expect.poll(() => sends(electronApp)).toEqual([...previous, 'same words', 'changed words']);
  await expect(failed).toHaveCount(0);
  await expect(field).toHaveValue('newer draft');
});
