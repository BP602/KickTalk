import path from 'node:path';
import { exposeChatStore, REPO } from '../scripts/lib/isolated-gui-smoke.mjs';
import { expect, test } from './support/fixtures.mjs';

const CLIP = 'clip_01M9P95ZP6KV5DGCPAPX50P1RH';
const ROOM = {
  id: 9001, username: 'channel-one', slug: 'channel-one', displayName: 'channel-one',
  streamerData: { id: 9001, user_id: 9001, user: { id: 9001, username: 'channel-one', profile_pic: null }, livestream: null, subscriber_badges: [] },
  isStreamerLive: false, userChatroomInfo: {}, chatroomInfo: {}, channel7TVEmotes: [], emotes: [], order: 1,
};
const message = (id, content) => ({
  id: `synthetic-${id}`, type: 'message', content, metadata: {}, created_at: new Date(0).toISOString(), is_old: false,
  sender: { id: 9101, username: 'viewer-a', slug: 'viewer-a', identity: { color: '#4a8', badges: [] } },
});

// Kick, the clip CDN and the image host are served by an https protocol handler in main, so the real preload request
// (axios over XHR) and <img> loads run without leaving the host. Every https request is recorded; other hosts are cancelled.
test('clip and image links show inline previews; other links and non-images show none', async ({ app }) => {
  const { electronApp, page } = app;
  await expect(page.locator('.chatPageContainer')).toBeVisible();
  await electronApp.evaluate(({ protocol, session, nativeImage }, clipId) => {
    const png = (width, height, rgba) => nativeImage.createFromBitmap(
      Buffer.alloc(width * height * 4, Buffer.from(rgba)), { width, height },
    ).toPNG();
    globalThis.__previewRequests = [];
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://*/*'] }, (details, callback) => {
      const url = new URL(details.url);
      globalThis.__previewRequests.push(`${url.hostname}${url.pathname}`);
      callback({ cancel: !['kick.com', 'clips.kick.com', 'kappalol.com'].includes(url.hostname) });
    });
    protocol.handle('https', async (request) => {
      const url = new URL(request.url);
      if (url.hostname === 'kick.com' && url.pathname === `/api/v2/clips/${clipId}`) {
        // Kick answers the app's file:// origin with a matching allow-origin header.
        const origin = request.headers.get('origin') || '*';
        return Response.json({ clip: {
          id: clipId, title: 'Crash', duration: 75, views: 1380, is_mature: true,
          thumbnail_url: `https://clips.kick.com/clips/20/${clipId}/thumbnail.webp`,
          channel: { username: 'neutreN' }, creator: { username: 'd0LAAA' }, category: { name: 'GTA' },
        } }, { headers: { 'access-control-allow-origin': origin } });
      }
      if (url.hostname === 'clips.kick.com') return new Response(png(32, 18, [200, 60, 60, 255]), { headers: { 'content-type': 'image/png' } });
      if (url.hostname === 'kappalol.com' && url.pathname === '/ySzXKx') {
        return new Response(png(60, 40, [60, 120, 220, 255]), { headers: { 'content-type': 'image/png' } });
      }
      if (url.hostname === 'kappalol.com') return new Response('<html>not an image</html>', { headers: { 'content-type': 'text/html' } });
      return new Response('', { status: 404 });
    });
  }, CLIP);
  await exposeChatStore(page, path.join(REPO, 'out'));

  await page.evaluate(({ room, messages }) => {
    window.__fixtureStore.setState({ chatrooms: [room], messages: { [room.id]: [] } });
    for (const msg of messages) window.__fixtureStore.getState().addMessage(room.id, msg);
  }, {
    room: ROOM,
    messages: [
      message(1, `clip https://kick.com/neutren/clips/${CLIP}`),
      message(2, 'pic https://kappalol.com/ySzXKx'),
      message(3, 'page https://kappalol.com/notAnImage'),
      message(4, 'elsewhere https://www.example.com/cat.png'),
      message(5, 'plain http://www.example.org/x'),
    ],
  });

  const body = page.locator('.chatBody');
  const row = (text) => body.locator('.chatMessageItem', { hasText: text });

  // Link text drops "https://" and "www."; plain http:// stays visible. The href and tooltip keep the full address.
  const link = (text) => row(text).locator('.chatMessageContent a');
  await expect(link('clip ')).toHaveText(`kick.com/neutren/clips/${CLIP}`);
  await expect(link('elsewhere ')).toHaveText('example.com/cat.png');
  await expect(link('elsewhere ')).toHaveAttribute('href', 'https://www.example.com/cat.png');
  await expect(link('elsewhere ')).toHaveAttribute('title', 'https://www.example.com/cat.png');
  await expect(link('plain ')).toHaveText('http://example.org/x');

  const clip = row('clip ').locator('.linkPreviewClip');
  await expect(clip).toHaveAttribute('href', `https://kick.com/neutren/clips/${CLIP}`);
  await expect(clip.locator('.linkPreviewTitle')).toHaveText('Crash');
  await expect(clip.locator('.linkPreviewDuration')).toHaveText('1:15');
  await expect(clip.locator('.linkPreviewMeta').first()).toHaveText(/^neutreN · 1\.4K views$/);
  await expect(clip.locator('.linkPreviewMeta').nth(1)).toHaveText('Clipped by d0LAAA');
  await expect.poll(() => clip.locator('img').evaluate((img) => img.complete && img.naturalWidth)).toBe(32);

  const image = row('pic ').locator('.linkPreviewImage img');
  await expect.poll(() => image.evaluate((img) => img.complete && img.naturalWidth)).toBe(60);
  expect((await image.boundingBox()).height).toBe(120);

  // A page on an allowlisted host fails to load as an image and collapses; other hosts are never contacted.
  await expect.poll(() => electronApp.evaluate(() => globalThis.__previewRequests)).toContain('kappalol.com/notAnImage');
  await expect(row('page ').locator('.linkPreviews')).toBeHidden();
  await expect(row('page ').locator('.linkPreview')).toHaveCount(0);
  await expect(row('elsewhere ').locator('.linkPreview')).toHaveCount(0);
  const requested = await electronApp.evaluate(() => globalThis.__previewRequests);
  expect(requested.filter((entry) => entry.includes('example.'))).toEqual([]);

  if (process.env.KT_PREVIEW_SHOT) {
    // The startup splash stays over the window in this harness; it is hidden only for the picture.
    await page.addStyleTag({ content: '.loaderContainer { display: none !important; }' });
    await page.screenshot({ path: process.env.KT_PREVIEW_SHOT });
  }

  // A pinned message shows its previews once expanded; the collapsed pin stays one line.
  await page.evaluate(({ roomId, clipId }) => window.__fixtureStore.getState().handlePinnedMessageCreated(roomId, {
    message: {
      id: 'synthetic-pin', content: `pinned https://kick.com/neutren/clips/${clipId} https://kappalol.com/ySzXKx`,
      created_at: new Date(0).toISOString(), sender: { id: 9101, username: 'viewer-a', identity: { color: '#4a8', badges: [] } },
    },
    pinned_by: { id: 9001, username: 'channel-one', identity: { badges: [] } },
  }), { roomId: ROOM.id, clipId: CLIP });
  const pin = page.locator('.pinnedMessage');
  await expect(pin.locator('.pinnedMessageContent a').first()).toHaveText(`kick.com/neutren/clips/${CLIP}`);
  await expect(pin.locator('.linkPreview')).toHaveCount(0);
  await pin.getByRole('button', { name: 'Expand Pinned Message' }).click();
  await expect(pin.locator('.linkPreviewClip .linkPreviewTitle')).toHaveText('Crash');
  await expect.poll(() => pin.locator('.linkPreviewImage img').evaluate((img) => img.complete && img.naturalWidth)).toBe(60);
  if (process.env.KT_PREVIEW_SHOT) await page.screenshot({ path: process.env.KT_PREVIEW_SHOT.replace(/\.png$/, '-pin.png') });
});
