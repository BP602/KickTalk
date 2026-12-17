import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { exposeChatStore, REPO, startMediaServer } from '../scripts/lib/isolated-gui-smoke.mjs';
import { expect, test, windowMatching } from './support/fixtures.mjs';

const ROOM_ID = 9501;
const CHANNEL = {
  id: 9502,
  user_id: 9502,
  slug: 'fixture-kick',
  chatroom: { id: ROOM_ID },
  user: { id: 9502, username: 'fixture-kick' },
  livestream: null,
  subscriber_badges: [],
};
const ACCOUNT = { id: 9503, username: 'fixture-viewer', identity: { color: '#58ad8d', badges: [] } };
const AUTHOR = { id: 9504, username: 'thread-author', identity: { color: '#a38be1', badges: [] } };
const ROOT = { id: 'kick-root', content: 'Synthetic Kick thread root' };
const METADATA = { original_message: ROOT, original_sender: AUTHOR };
const REPLY = 'Reply from the detached Kick composer';
const ECHO_ID = 'kick-accepted-reply';
const TOKEN = 'offline-kick-token';
const API_ACCEPTED = 'e2e:kick-reply-http-accepted';
const PROFILE = '/api/v1/user';
const HISTORY = `/api/v2/channels/${CHANNEL.id}/messages`;
const SEND = `/api/v2/messages/send/${ROOM_ID}`;
const STV = '/v4/gql';

const publication = (message) => ({
  kind: 'publication',
  event: 'App\\Events\\ChatMessageEvent',
  channel: `chatrooms.${ROOM_ID}.v2`,
  data: JSON.stringify({ chatroom_id: ROOM_ID, created_at: new Date().toISOString(), ...message }),
});

const push = (electronApp, ...events) =>
  electronApp.evaluate(
    ({ BrowserWindow }, payloads) => {
      const main = BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().endsWith('/index.html'));
      for (const payload of payloads) main.webContents.send('kick:realtime:event', payload);
    },
    events.map((event) => ({ chatroomId: ROOM_ID, ...event })),
  );

const rowsForReply = (page) =>
  page.evaluate(
    ({ room, content }) =>
      window.__fixtureStore
        .getState()
        .messages[room]?.filter((row) => row.content === content)
        .map(({ id, state, isOptimistic }) => ({ id, state, isOptimistic })),
    { room: ROOM_ID, content: REPLY },
  );

// Screenshot evidence must show the marker: rendered, fully inside the viewport and not covered by another element.
// elementFromPoint ignores pointer-events:none overlays such as the splash loader, so callers also wait for it separately.
const expectPresented = async (locator) => {
  await expect(locator).toBeVisible();
  await expect(locator).toBeInViewport({ ratio: 1 });
  await expect
    .poll(() =>
      locator.evaluate((node) => {
        const { left, top, width, height } = node.getBoundingClientRect();
        if (width < 2 || height < 2) return false;
        return [
          [left + width / 2, top + height / 2],
          [left + 1, top + 1],
          [left + width - 1, top + height - 1],
        ].every(([x, y]) => node.contains(document.elementFromPoint(x, y)));
      }),
    )
    .toBe(true);
};

// WCAG 2.x contrast of the rendered text against the element's own (expected opaque) background.
const expectReadable = async (locator, minimum = 4.5) => {
  const ratio = await locator.evaluate((node) => {
    const pixel = (css) => {
      const context = document.createElement('canvas').getContext('2d');
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = css;
      context.fillRect(0, 0, 1, 1);
      return Array.from(context.getImageData(0, 0, 1, 1).data);
    };
    const style = getComputedStyle(node);
    const [br, bg, bb, ba] = pixel(style.backgroundColor);
    if (ba !== 255) throw new Error(`status background is not opaque: ${style.backgroundColor}`);
    const [tr, tg, tb, ta] = pixel(style.color);
    const a = ta / 255;
    const text = [tr, tg, tb].map((c, i) => c * a + [br, bg, bb][i] * (1 - a));
    const luminance = (rgb) => {
      const [r, g, b] = rgb.map((c) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const [hi, lo] = [luminance(text), luminance([br, bg, bb])].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  });
  expect(ratio, 'rendered text/background contrast').toBeGreaterThanOrEqual(minimum);
};

const expectSplashGone = (page) => expect(page.locator('.loaderContainer')).toHaveCSS('opacity', '0');

const connection = (page) =>
  page.evaluate((room) => window.__fixtureStore.getState().kickConnectionStates[room]?.state, ROOM_ID);

test('Kick confirms a detached reply from the main echo and shows an unrecoverable history gap', async ({ app }) => {
  const { electronApp, profile } = app;
  const shots = path.join(REPO, '.scratch', 'chat-reliability');
  mkdirSync(shots, { recursive: true });
  const scratch = mkdtempSync(path.join(shots, 'kick-e2e-'));
  const sends = [];
  let historyRequests = 0;
  let failedHistoryRequests = 0;
  let historyUnavailable = false;
  const server = await startMediaServer(0, async (request, response) => {
    let status = 200;
    let data;
    if (request.method === 'GET' && request.url === PROFILE) {
      data = ACCOUNT;
    } else if (request.method === 'POST' && request.url === STV) {
      request.resume();
      data = { data: { users: { userByConnection: null } } };
    } else if (request.method === 'GET' && request.url === HISTORY) {
      historyRequests += 1;
      if (historyUnavailable) {
        failedHistoryRequests += 1;
        status = 503;
      }
      data = { data: { messages: [] } };
    } else if (request.method === 'POST' && request.url === SEND) {
      let body = '';
      for await (const chunk of request) body += chunk;
      sends.push({ authorization: request.headers.authorization, body });
      data = { data: { id: ECHO_ID }, status: { code: 200, message: 'OK' } };
    } else {
      status = 404;
    }
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
  });

  try {
    const redirects = [PROFILE, HISTORY, SEND].map((route) => [`https://kick.com${route}`, route]);
    redirects.push([`https://7tv.io${STV}`, STV]);
    const origin = `http://127.0.0.1:${server.address().port}`;
    const preload = path.join(scratch, 'kick-http.cjs');
    // The unsandboxed preload uses Node Axios, outside Playwright's browser routing. Redirect only these exact
    // API URLs before the real preload loads; keep its auth, send, response handling and all app IPC intact.
    writeFileSync(
      preload,
      `
      const axios = require('axios');
      const { ipcRenderer } = require('electron');
      const { setImmediate } = require('node:timers');
      const redirects = new Map(${JSON.stringify(redirects.map(([url, route]) => [url, `${origin}${route}`]))});
      axios.interceptors.request.use((config) => {
        const url = redirects.get(config.url);
        return url ? { ...config, url, adapter: 'http', proxy: false } : config;
      });
      axios.interceptors.response.use((response) => {
        if (response.config.url === ${JSON.stringify(`${origin}${SEND}`)}) {
          setImmediate(() => ipcRenderer.send(${JSON.stringify(API_ACCEPTED)}));
        }
        return response;
      });
    `,
    );
    await electronApp.evaluate(
      ({ ipcMain, session }, { filePath, accepted }) => {
        globalThis.__ktKickReplyApiAccepted = false;
        ipcMain.once(accepted, () => {
          globalThis.__ktKickReplyApiAccepted = true;
        });
        session.defaultSession.registerPreloadScript({ type: 'frame', filePath });
      },
      { filePath: preload, accepted: API_ACCEPTED },
    );
    writeFileSync(
      path.join(profile, 'config.env'),
      JSON.stringify({ SESSION_TOKEN: TOKEN, KICK_SESSION: 'offline-xsrf' }),
    );
    const { page } = app;
    await page.reload();
    await expect(page.locator('.chatPageContainer')).toBeVisible();
    await expectSplashGone(page);
    await exposeChatStore(page, path.join(REPO, 'out'));
    await page.evaluate((kick) => window.__fixtureStore.getState().addRooms({ kick }), CHANNEL);
    await expect(page.locator('.chatroomStreamerActive')).toContainText(CHANNEL.slug);
    await expect.poll(() => connection(page)).toBe('connecting');
    await expect.poll(() => historyRequests).toBeGreaterThan(0);
    await expect.poll(() => page.evaluate(() => window.app.auth.getKickAccountId())).toBe(String(ACCOUNT.id));
    await expect.poll(() => page.evaluate(() => window.__fixtureStore.getState().currentUser?.id)).toBe(ACCOUNT.id);
    await push(electronApp, { kind: 'state', state: 'connected', attempt: 0 });
    await expect.poll(() => connection(page)).toBe('connected');

    await test.step('the detached composer waits for the main chat echo', async () => {
      const anchor = {
        id: 'kick-thread-anchor',
        content: 'Synthetic reply to the root',
        type: 'reply',
        sender: ACCOUNT,
        metadata: METADATA,
      };
      await push(electronApp, publication({ ...ROOT, type: 'message', sender: AUTHOR }), publication(anchor));
      await page.locator(`[data-message-id="${anchor.id}"] .chatMessageReplyTextContent`).click();
      const thread = await windowMatching(electronApp, 'replyThread.html');
      await expect(thread.getByText(anchor.content, { exact: true })).toBeVisible();
      const editor = thread.locator('.replyThreadInput [contenteditable="true"]');
      await editor.fill(REPLY);
      await editor.press('Enter');

      await expect.poll(() => electronApp.evaluate(() => globalThis.__ktKickReplyApiAccepted)).toBe(true);
      expect(sends.map(({ authorization, body }) => ({ authorization, body: JSON.parse(body) }))).toMatchObject([
        {
          authorization: `Bearer ${TOKEN}`,
          body: {
            content: REPLY,
            type: 'reply',
            metadata: { original_message: ROOT, original_sender: { username: AUTHOR.username } },
          },
        },
      ]);
      await expect
        .poll(() => rowsForReply(page))
        .toEqual([{ id: expect.any(String), state: 'optimistic', isOptimistic: true }]);
      const visibleReply = page.locator('.chatBody .chatMessageItem').filter({ hasText: REPLY });
      await expect(visibleReply).toHaveClass(/\boptimistic\b/);
      const status = thread.getByRole('status').filter({ hasText: /^(Sending reply…|Reply confirmed\.)$/ });
      await expect(status).toHaveText('Sending reply…');

      await push(electronApp, publication({ ...anchor, id: ECHO_ID, content: REPLY }));
      await expect.poll(() => rowsForReply(page)).toEqual([{ id: ECHO_ID, state: 'confirmed', isOptimistic: false }]);
      await expect(visibleReply).toHaveAttribute('data-message-id', ECHO_ID);
      await expect(status).toHaveText('Reply confirmed.');
      expect(sends).toHaveLength(1);
      await expectPresented(status);
      await expectReadable(status);
      await expectPresented(thread.getByText(anchor.content, { exact: true }));
      await thread.screenshot({ path: path.join(shots, 'reply.png') });
    });

    await test.step('the outage is visible even when the history API cannot repair it', async () => {
      const gap = page.locator('.chatBody').getByText(/Some messages may be missing/);
      await expect(gap).toHaveCount(0);
      await push(electronApp, { kind: 'state', state: 'reconnecting', attempt: 1 });
      await expect.poll(() => connection(page)).toBe('reconnecting');
      historyUnavailable = true;
      await push(electronApp, { kind: 'state', state: 'connected', attempt: 0 });
      await expect.poll(() => connection(page)).toBe('connected');
      await expect.poll(() => failedHistoryRequests).toBeGreaterThan(0);
      await expect(gap).toHaveCount(1);
      await expect(gap).toBeVisible();
      await expectSplashGone(page);
      await expectPresented(gap);
      await page.screenshot({ path: path.join(shots, 'gap.png') });
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(scratch, { recursive: true, force: true });
  }
});
