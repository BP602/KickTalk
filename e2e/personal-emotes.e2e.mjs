import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { exposeChatStore, REPO, startMediaServer } from '../scripts/lib/isolated-gui-smoke.mjs';
import { closeDialog, expect, test, windowMatching } from './support/fixtures.mjs';

const KICK = 'https://kick.com';
const STV = 'https://7tv.io';
const TOKEN = 'offline-personal-emotes-token';
const SESSION = 'offline-personal-emotes-session';
const ACCOUNT = {
  id: 9603,
  username: 'emote-fixture-viewer',
  slug: 'emote-fixture-viewer',
  identity: { color: '#58ad8d', badges: [] },
};
const ROOM_ID = 9601;
const ROOM = {
  id: 9602,
  user_id: 9602,
  slug: 'personal-emote-fixture',
  chatroom: { id: ROOM_ID },
  user: { id: 9602, username: 'personal-emote-fixture' },
  livestream: null,
  subscriber_badges: [],
};
const CHANNEL = `/api/v2/channels/${ROOM.slug}`;
const HISTORY = `/api/v2/channels/${ROOM.id}/messages`;
const GLOBAL_SET = '/v3/emote-sets/global';
const CHANNEL_SET = `/v3/users/kick/${ROOM.user_id}`;
const GQL = '/v4/gql';
const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function delayedProfile(id, name) {
  const gate = Promise.withResolvers();
  const personalEmoteSet = {
    id: `${id}-set`,
    name: 'Offline Personal',
    capacity: 5,
    emotes: {
      items: [
        {
          id,
          alias: name,
          addedAt: '2026-01-01T00:00:00Z',
          addedById: null,
          flags: { zeroWidth: false },
          emote: {
            id,
            defaultName: name,
            images: [
              {
                url: `https://cdn.7tv.app/emote/${id}/1x.webp`,
                mime: 'image/webp',
                width: 28,
                height: 28,
                frameCount: 1,
              },
            ],
          },
        },
      ],
    },
  };
  return {
    id,
    name,
    gate,
    requested: false,
    data: {
      users: {
        userByConnection: {
          id: `${id}-profile`,
          personalEmoteSet,
          emoteSets: [{ id: personalEmoteSet.id, kind: 'PERSONAL' }],
        },
      },
    },
  };
}

const image = (scope, { name }) => scope.getByRole('img', { name, exact: true });

function publication(id, content) {
  return {
    kind: 'publication',
    chatroomId: ROOM_ID,
    event: 'App\\Events\\ChatMessageEvent',
    channel: `chatrooms.${ROOM_ID}.v2`,
    data: JSON.stringify({
      id,
      content,
      type: 'message',
      chatroom_id: ROOM_ID,
      sender: ACCOUNT,
      metadata: {},
      created_at: new Date().toISOString(),
    }),
  };
}

async function installBrowserRoutes(electronApp, origin, profiles) {
  const redirects = [[`${KICK}/`, `${origin}/login`]];
  for (const { id } of profiles) {
    for (const scale of [1, 2, 3, 4]) {
      for (const suffix of ['', '_static']) {
        const source = `https://cdn.7tv.app/emote/${id}/${scale}x${suffix}.webp`;
        redirects.push([source, `${origin}/emote.png`]);
      }
    }
  }
  await electronApp.evaluate((_electron, entries) => {
    for (const [source, target] of entries) globalThis.__ktE2eLoopbackRedirects.set(source, target);
  }, redirects);
}

async function signIn({ electronApp, page }) {
  await page.waitForFunction(() => window.preload.isReady());
  expect(await page.evaluate(() => window.app.auth.getKickAccountId())).toBeNull();
  const login = electronApp.waitForEvent('window');
  await page.evaluate(() => {
    void window.app.authDialog.auth({ type: 'kick' });
  });
  await (await login).waitForURL('**/login');
  // Model the completed Kick login at the cookie boundary. Main still reads and stores the tokens,
  // reloads the main window, and lets the real preload authenticate the new session.
  await Promise.all([
    page.waitForEvent('framenavigated', (frame) => frame === page.mainFrame()),
    electronApp.evaluate(
      async ({ session }, { url, token, value }) => {
        await session.defaultSession.cookies.set({ url, name: 'session_token', value: token });
        await session.defaultSession.cookies.set({ url, name: 'kick_session', value });
      },
      { url: `${KICK}/`, token: TOKEN, value: SESSION },
    ),
  ]);
}

async function expectReplyThreadEmotes({ electronApp, page }, profile, previous) {
  const root = { id: `root-${profile.id}`, content: 'Thread root' };
  await page.evaluate((data) => window.app.replyThreadDialog.open(data), {
    chatroomId: ROOM_ID,
    accountId: ACCOUNT.id,
    originalMessageId: root.id,
    messages: [
      {
        id: `reply-${profile.id}`,
        type: 'reply',
        content: 'Thread reply',
        chatroom_id: ROOM_ID,
        sender: ACCOUNT,
        created_at: new Date().toISOString(),
        metadata: { original_message: root, original_sender: { id: ACCOUNT.id, username: ACCOUNT.username } },
      },
    ],
    settings: {},
  });
  const thread = await windowMatching(electronApp, 'replyThread.html');
  await thread.locator('.chatInput[contenteditable="true"]').pressSequentially(':OfflineWave');
  const suggestions = thread.locator('.inputSuggestions');
  await expect(image(suggestions, profile)).toBeVisible();
  if (previous) await expect(image(suggestions, previous)).toHaveCount(0);
  await closeDialog(thread);
}

async function expectHydration({ electronApp, page }, profile, previous) {
  const navigations = [];
  const onNavigation = (frame) => {
    if (frame === page.mainFrame()) navigations.push(frame.url());
  };
  page.on('framenavigated', onNavigation);
  try {
    await expect.poll(() => profile.requested).toBe(true);
    await expect(page.locator('.chatPageContainer')).toBeVisible();
    await exposeChatStore(page, path.join(REPO, 'out'));
    if (!previous) {
      await page.evaluate((kick) => window.__fixtureStore.getState().addRooms({ kick }), ROOM);
    }
    await expect(page.locator('.chatroomStreamerActive')).toContainText(ROOM.slug);
    await expect
      .poll(() => page.evaluate((id) => window.__fixtureStore.getState().kickConnectionStates[id]?.state, ROOM_ID))
      .toBe('connecting');

    const pickerButton = page.getByRole('button', { name: '7TV Emotes', exact: true });
    const picker = page.locator('.emoteDialog');
    await pickerButton.click();
    await expect(picker).toBeVisible();
    await expect(image(picker, profile)).toHaveCount(0);

    const message = publication(`incoming-${profile.id}`, `${previous ? `${previous.name} ` : ''}${profile.name}`);
    await electronApp.evaluate(({ BrowserWindow }, payload) => {
      const main = BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().endsWith('/index.html'));
      main.webContents.send('kick:realtime:event', payload);
    }, message);
    const content = page.locator(`[data-message-id="incoming-${profile.id}"] .chatMessageContent`);
    await expect(content).toContainText(profile.name);
    await expect(image(content, profile)).toHaveCount(0);

    // Release only after the open picker and live message have both rendered without the profile.
    profile.gate.resolve();
    await expect.poll(() => page.evaluate(() => window.app.auth.getKickAccountId())).toBe(String(ACCOUNT.id));
    await expect(image(picker, profile)).toBeVisible();
    await expect(image(picker, profile)).toHaveAttribute('data-emote-id', profile.id);
    if (previous) await expect(image(picker, previous)).toHaveCount(0);
    await pickerButton.click();
    await expect(picker).toHaveCount(0);

    const rendered = image(content, profile);
    await expect(rendered).toBeVisible();
    await expect(rendered).toHaveAttribute('data-emote-id', profile.id);
    await expect.poll(() => rendered.evaluate((img) => img.naturalWidth)).toBeGreaterThan(0);
    if (previous) {
      await expect(content).toContainText(previous.name);
      await expect(image(content, previous)).toHaveCount(0);
    }

    await page.locator('.chatInput[contenteditable="true"]').pressSequentially(':OfflineWave');
    const suggestions = page.locator('.inputSuggestions');
    await expect(image(suggestions, profile)).toBeVisible();
    await expect(image(suggestions, profile)).toHaveAttribute('data-emote-id', profile.id);
    if (previous) await expect(image(suggestions, previous)).toHaveCount(0);
    await expectReplyThreadEmotes({ electronApp, page }, profile, previous);
    expect(navigations).toEqual([]);
  } finally {
    page.off('framenavigated', onNavigation);
  }
}

test('a delayed personal 7TV profile hydrates the open Kick chat and replaces old emotes after restart', async ({
  app,
}) => {
  const first = delayedProfile('offline-first', 'OfflineWaveFirst');
  const next = delayedProfile('offline-next', 'OfflineWaveNext');
  let current = first;
  const getResponses = new Map([
    [CHANNEL, ROOM],
    [`${CHANNEL}/me`, {}],
    [`${CHANNEL}/polls`, { status: { code: 404 } }],
    [HISTORY, { data: { messages: [] } }],
    [`/emotes/${ROOM.slug}`, []],
    ['/api/v2/silenced-users', []],
    [GLOBAL_SET, { id: 'offline-global', name: 'Offline Global', emotes: [] }],
  ]);
  const server = await startMediaServer(0, async (request, response) => {
    const { pathname } = new URL(request.url, 'http://127.0.0.1');
    const json = (body, status = 200) =>
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (request.method === 'GET') {
      if (pathname === '/login')
        return response.writeHead(200, { 'content-type': 'text/html' }).end('<title>Offline Kick login</title>');
      if (pathname === '/emote.png') return response.writeHead(200, { 'content-type': 'image/png' }).end(PIXEL);
      if (pathname === '/api/v1/user') {
        return request.headers.authorization === `Bearer ${TOKEN}` && request.headers['x-xsrf-token'] === SESSION
          ? json(ACCOUNT)
          : json({}, 401);
      }
      if (getResponses.has(pathname)) return json(getResponses.get(pathname));
    }
    if (request.method === 'POST' && pathname === GQL) {
      let body = '';
      for await (const chunk of request) body += chunk;
      const { variables } = JSON.parse(body);
      if (variables?.platformId !== String(ACCOUNT.id)) return json({}, 400);
      const profile = current;
      profile.requested = true;
      await profile.gate.promise;
      return json({ data: profile.data });
    }
    return json({}, 404);
  });

  const origin = `http://127.0.0.1:${server.address().port}`;
  const filePath = path.join(app.profile, 'e2e-preload.cjs');
  try {
    // As in kick-reliability, the real preload uses Node Axios. Rewrite exact URLs at that boundary, not the app API.
    const kickRoutes = ['/api/v1/user', ...[...getResponses.keys()].filter((route) => route !== GLOBAL_SET)];
    const redirects = [
      ...kickRoutes.map((route) => [`${KICK}${route}`, `${origin}${route}`]),
      ...[GQL, GLOBAL_SET, CHANNEL_SET].map((route) => [`${STV}${route}`, `${origin}${route}`]),
    ];
    writeFileSync(
      filePath,
      `
      const redirects = new Map(${JSON.stringify(redirects)});
      require('axios').interceptors.request.use((config) => {
        const url = redirects.get(config.url);
        return url ? { ...config, url, adapter: 'http', proxy: false } : config;
      });
    `,
    );
    await app.electronApp.evaluate(({ session }, preload) => {
      session.defaultSession.registerPreloadScript({ type: 'frame', filePath: preload });
    }, filePath);

    await test.step('fresh Kick sign-in hydrates the already-open picker and chat message', async () => {
      await installBrowserRoutes(app.electronApp, origin, [first]);
      await signIn(app);
      await expectHydration(app, first);
    });

    await test.step('the restarted session replaces cached emotes without reloading chat', async () => {
      current = next;
      const restarted = await app.restart();
      await installBrowserRoutes(restarted.electronApp, origin, [first, next]);
      await expectHydration(restarted, next, first);
    });
  } finally {
    first.gate.resolve();
    next.gate.resolve();
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
    rmSync(filePath, { force: true });
  }
});
