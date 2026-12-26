import { expect, test, windowMatching } from './support/fixtures.mjs';

// 7TV is served by an https protocol handler in main, so the dialog's real preload request path runs without leaving
// the host; every other https request gets a 404 from the same handler.
test('the user dialog shows the user 7TV personal emotes and renders them in their messages', async ({ app }) => {
  const { electronApp, page } = app;
  await expect(page.locator('.chatPageContainer')).toBeVisible();
  await electronApp.evaluate(({ protocol, session, nativeImage }) => {
    const pixel = nativeImage.createFromBitmap(Buffer.from([90, 200, 90, 255]), { width: 1, height: 1 }).toPNG();
    const item = (id, name) => ({
      id, alias: name, addedAt: '2026-01-01T00:00:00Z', addedById: null, flags: { zeroWidth: false },
      emote: {
        id, defaultName: name,
        images: [{ url: `https://cdn.7tv.app/emote/${id}/1x.png`, mime: 'image/png', size: 1, scale: 1, width: 28, height: 28, frameCount: 1 }],
      },
    });
    const personalSet = { id: 'personal', name: 'Personal', capacity: 5,
      emotes: { items: [item('EMOTEA', 'peepoWave'), item('EMOTEB', 'catNod')] } };
    const profiles = {
      9401: {
        id: 'stv-9401', personalEmoteSet: personalSet,
        emoteSets: [
          { id: 'personal', kind: 'PERSONAL' },
          { id: 'channel', kind: 'NORMAL' },
          { id: 'granted', kind: 'PERSONAL' },
        ],
      },
      9402: { id: 'stv-9402', personalEmoteSet: null, emoteSets: [] },
    };
    const grantedSets = {
      granted: { id: 'granted', name: 'Granted', capacity: 5,
        emotes: { items: [item('EMOTED', 'grantedEmote')] } },
    };
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://*/*'] }, (details, callback) => {
      callback({ cancel: !['7tv.io', 'cdn.7tv.app'].includes(new URL(details.url).hostname) });
    });
    protocol.handle('https', async (request) => {
      const url = new URL(request.url);
      if (url.hostname === '7tv.io' && url.pathname === '/v4/gql') {
        const { query, variables } = await request.json();
        if (query.includes('emoteSets(ids:')) {
          const emoteSets = (variables?.ids || []).map((id) => grantedSets[id] || null).filter(Boolean);
          return Response.json({ data: { emoteSets: { emoteSets } } });
        }
        const userByConnection = profiles[variables?.platformId] || null;
        return Response.json({ data: { users: { userByConnection } } });
      }
      if (url.hostname === 'cdn.7tv.app') return new Response(pixel, { headers: { 'content-type': 'image/png' } });
      return new Response('', { status: 404 });
    });
  });

  const logMessage = (sender, id, content) => page.evaluate((data) => window.app.logs.add(data), {
    chatroomId: 9001,
    userId: sender.id,
    message: { id, content, type: 'message', chatroom_id: 9001, created_at: '2026-12-11T21:57:00Z', sender },
  });
  const openDialog = (sender) => page.evaluate((user) => window.app.userDialog.open({
    sender: user, fetchedUser: { ...user }, chatroomId: 9001, sevenTVEmotes: [], cords: [0, 300],
  }), sender);

  const owner = { id: 9401, username: 'emote_owner', slug: 'emote-owner' };
  const other = { id: 9402, username: 'no_emotes', slug: 'no-emotes' };
  await logMessage(owner, 'owner-1', 'hi peepoWave notPersonal grantedEmote');
  await logMessage(other, 'other-1', 'hi peepoWave');

  await openDialog(owner);
  const dialog = await windowMatching(electronApp, 'user.html');
  const section = dialog.getByRole('region', { name: /7TV emotes/ });
  await expect(section.locator('img[data-emote-id]')).toHaveCount(3);
  await expect(section.locator('img[alt="peepoWave"]')).toHaveAttribute('data-emote-id', 'EMOTEA');
  // The granted personal set (fetched separately) is retained alongside the primary one.
  await expect(section.locator('img[alt="grantedEmote"]')).toHaveAttribute('data-emote-id', 'EMOTED');
  // Messages loaded before the 7TV answer are parsed again with the personal set; non-personal sets are left out.
  const messages = dialog.locator('.userDialogMessagesList');
  await expect(messages.locator('img[data-emote-id="EMOTEA"]')).toHaveCount(1);
  await expect(messages.locator('img[data-emote-id="EMOTED"]')).toHaveCount(1);
  await expect(messages).toContainText('notPersonal');

  // Another user's words never match the previous user's personal emotes.
  await openDialog(other);
  await expect(dialog.locator('.userDialogName')).toHaveText('no_emotes');
  await expect(messages).toContainText('hi peepoWave');
  await expect(messages.locator('img[data-emote-id]')).toHaveCount(0);
  await expect(dialog.getByRole('region', { name: /7TV emotes/ })).toHaveCount(0);
});
