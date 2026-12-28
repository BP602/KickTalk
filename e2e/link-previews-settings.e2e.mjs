import path from 'node:path';
import { exposeChatStore, REPO, waitFor } from '../scripts/lib/isolated-gui-smoke.mjs';
import { expect, readStore, test, windowMatching } from './support/fixtures.mjs';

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
const TWITCH = {
  id: 'twitch:7700', platform: 'twitch', broadcasterId: '7700',
  username: 'twitch_pal', slug: 'twitch_pal', displayName: 'Twitch Pal', live: false, order: 2,
};
const twitchMessage = (id, content, arrival, extra = {}) => ({
  id, content, arrival, platform: 'twitch', type: 'message', chatroom_id: TWITCH.id,
  created_at: new Date(0).toISOString(), isRead: true,
  sender: { id: 'twitch:9101', username: 'viewer_b', displayName: 'Viewer B' },
  ...extra,
});

// Kick, the image host and a news site are served by an https protocol handler in main. Main's page fetch (Electron
// net) goes through the same handler; its DNS check is answered with a public address so no lookup leaves the host.
test('one Link Previews setting controls Kick and Twitch chat', async ({ app }) => {
  const { electronApp, page, profile } = app;
  await expect(page.locator('.chatPageContainer')).toBeVisible();
  await electronApp.evaluate(({ protocol, session, nativeImage }, clipId) => {
    const png = (width, height, rgba) => nativeImage.createFromBitmap(
      Buffer.alloc(width * height * 4, Buffer.from(rgba)), { width, height },
    ).toPNG();
    globalThis.__previewRequests = [];
    session.defaultSession.resolveHost = async () => ({ endpoints: [{ address: '93.184.215.14', family: 'ipv4' }] });
    const allowed = ['kick.com', 'clips.kick.com', 'kappalol.com', 'news.example.com'];
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://*/*'] }, (details, callback) => {
      const url = new URL(details.url);
      globalThis.__previewRequests.push(`${url.hostname}${url.pathname}`);
      callback({ cancel: !allowed.includes(url.hostname) });
    });
    protocol.handle('https', async (request) => {
      const url = new URL(request.url);
      if (url.hostname === 'kick.com' && url.pathname === `/api/v2/clips/${clipId}`) {
        return Response.json({ clip: {
          id: clipId, title: 'Crash', duration: 75, views: 1380,
          thumbnail_url: `https://clips.kick.com/clips/20/${clipId}/thumbnail.webp`,
          channel: { username: 'neutreN' }, creator: { username: 'd0LAAA' },
        } }, { headers: { 'access-control-allow-origin': request.headers.get('origin') || '*' } });
      }
      if (url.hostname === 'clips.kick.com') return new Response(png(32, 18, [200, 60, 60, 255]), { headers: { 'content-type': 'image/png' } });
      if (url.hostname === 'kappalol.com') return new Response(png(60, 40, [60, 120, 220, 255]), { headers: { 'content-type': 'image/png' } });
      if (url.hostname === 'news.example.com' && url.pathname === '/removed') {
        return new Response('<html><head><title>Removed story</title></head></html>', {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      if (url.hostname === 'news.example.com' && url.pathname === '/story') {
        return new Response(
          '<!doctype html><html><head><title>Fallback</title><meta property="og:title" content="Synthetic headline about a stream">'
          + '<meta property="og:site_name" content="Example News"><meta property="og:image" content="/og.png"></head><body></body></html>',
          { headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }
      if (url.hostname === 'news.example.com' && url.pathname === '/og.png') {
        return new Response(png(64, 36, [60, 200, 90, 255]), { headers: { 'content-type': 'image/png' } });
      }
      return new Response('', { status: 404 });
    });
  }, CLIP);
  await exposeChatStore(page, path.join(REPO, 'out'));

  await page.evaluate(({ room, twitch, messages, twitchMessages }) => {
    const store = window.__fixtureStore;
    store.setState({
      chatrooms: [room, twitch],
      pairs: [{ kickId: room.id, twitchId: twitch.id, combined: true, target: 'kick' }],
      currentChatroomId: room.id,
      messages: { [room.id]: [], [twitch.id]: twitchMessages },
    });
    for (const msg of messages) store.getState().addMessage(room.id, msg);
  }, {
    room: ROOM,
    messages: [
      message(1, `clip https://kick.com/neutren/clips/${CLIP}`),
      message(2, 'pic https://kappalol.com/ySzXKx'),
      message(3, 'news https://news.example.com/story'),
    ],
    twitch: TWITCH,
    twitchMessages: [
      twitchMessage('tw-image', 'Twitch image https://kappalol.com/ySzXKx', 100),
      twitchMessage('tw-story', 'Twitch story https://news.example.com/story', 101, {
        type: 'reply', reply: { parent_user_name: 'Viewer A', parent_message_body: 'A related link' },
      }),
      twitchMessage('tw-removed', 'Twitch removed https://news.example.com/removed', 102, { deleted: true }),
      twitchMessage('tw-uncertain', 'Twitch uncertain https://news.example.com/uncertain', 103, { state: 'uncertain' }),
    ],
  });

  const body = page.locator('.chatBody');
  // The key press marks the jump as the reader's; without input, a list still growing around previews returns to its end.
  const scrollChat = (end) => body.locator('.chatMessageScroller').evaluate((element, last) => {
    if (!last) element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home' }));
    element.scrollTo({ top: last ? element.scrollHeight : 0, behavior: 'instant' });
  }, end);
  const previews = (text) => body.locator('[data-source="kick"] .chatMessageItem', { hasText: text }).locator('.linkPreview');
  const twitchRow = (id) => body.locator(`[data-message-id="${id}"]`);
  const twitchPreview = (id) => twitchRow(id).locator('.linkPreview');
  const newsRequested = async () => (await electronApp.evaluate(() => globalThis.__previewRequests))
    .some((entry) => entry.startsWith('news.example.com'));

  // Default: clips and images. The news page is never fetched.
  await expect(previews('clip ').locator('.linkPreviewTitle')).toHaveText('Crash');
  await expect.poll(() => previews('pic ').locator('img').evaluate((img) => img.complete && img.naturalWidth)).toBe(60);
  await expect(previews('news ')).toHaveCount(0);
  await expect.poll(() => twitchPreview('tw-image').locator('img').evaluate((img) => img.complete && img.naturalWidth)).toBe(60);
  await expect(twitchRow('tw-story').locator('.chatMessageContent a')).toHaveAttribute('href', 'https://news.example.com/story');
  await expect(twitchPreview('tw-story')).toHaveCount(0);
  expect(await newsRequested()).toBe(false);

  await page.locator('.titleBarSettingsBtn').click();
  const settings = await windowMatching(electronApp, 'settings.html');
  await settings.getByRole('button', { name: 'Appearance', exact: true }).click();
  const select = async (label, stored) => {
    const dropdown = settings.getByRole('combobox', { name: 'Link Previews' });
    await dropdown.press('ArrowDown');
    await settings.getByRole('option', { name: label, exact: true }).click();
    await expect(dropdown).toContainText(label);
    await waitFor(`linkPreviews=${stored} written to the isolated store`, () => readStore(profile).chatrooms?.linkPreviews === stored);
  };
  await expect(settings.getByRole('combobox', { name: 'Link Previews' })).toContainText('Clips and images');

  await select('All links', 'full');
  const news = previews('news ');
  await expect(news).toHaveClass(/linkPreviewPage/);
  await expect(news).toHaveAttribute('href', 'https://news.example.com/story');
  await expect(news.locator('.linkPreviewTitle')).toHaveText('Synthetic headline about a stream');
  await expect(news.locator('.linkPreviewMeta')).toHaveText('Example News');
  // The wrapped title shows two whole lines and the site name stays inside the fixed-height card.
  expect(await news.evaluate((card) => {
    const title = card.querySelector('.linkPreviewTitle');
    const meta = card.querySelector('.linkPreviewMeta');
    return {
      lines: title.clientHeight / parseFloat(getComputedStyle(title).lineHeight),
      metaInside: meta.getBoundingClientRect().bottom <= card.getBoundingClientRect().bottom,
    };
  })).toEqual({ lines: 2, metaInside: true });
  await expect.poll(() => news.locator('img').evaluate((img) => img.complete && img.naturalWidth)).toBe(64);
  // All links makes the combined list taller than the viewport, so exercise each end of the virtual list.
  await scrollChat(false);
  await expect(previews('clip ').locator('.linkPreviewTitle')).toHaveText('Crash');
  await expect(previews('pic ')).toHaveCount(1);
  await scrollChat(true);
  await expect(twitchPreview('tw-story').locator('.linkPreviewTitle')).toHaveText('Synthetic headline about a stream');
  await expect.poll(() => twitchPreview('tw-story').locator('img').evaluate((img) => img.complete && img.naturalWidth)).toBe(64);
  // Moderation dims a delivered message and its preview. Unconfirmed sends never fetch one.
  await expect(twitchPreview('tw-removed').locator('.linkPreviewTitle')).toHaveText('Removed story');
  await expect(twitchRow('tw-removed').locator('.linkPreviews')).toHaveCSS('opacity', '0.25');
  await expect(twitchRow('tw-uncertain')).toBeVisible();
  await expect(twitchPreview('tw-uncertain')).toHaveCount(0);
  const requested = await electronApp.evaluate(() => globalThis.__previewRequests);
  expect(requested.filter((entry) => entry === 'news.example.com/story')).toHaveLength(1);
  expect(requested.filter((entry) => entry === 'news.example.com/removed')).toHaveLength(1);
  expect(requested).not.toContain('news.example.com/uncertain');
  if (process.env.KT_PREVIEW_SHOT) {
    await page.screenshot({ path: process.env.KT_PREVIEW_SHOT.replace(/\.png$/, '-full.png') });
  }

  await select('Kick clips', 'clips');
  await expect(previews('pic ')).toHaveCount(0);
  await expect(previews('news ')).toHaveCount(0);
  await expect(previews('clip ').locator('.linkPreviewTitle')).toHaveText('Crash');
  await expect(twitchPreview('tw-image')).toHaveCount(0);
  await expect(twitchPreview('tw-story')).toHaveCount(0);
  await expect(twitchPreview('tw-removed')).toHaveCount(0);

  await select('Off', 'off');
  await expect(body.locator('.linkPreview')).toHaveCount(0);
  await expect(twitchRow('tw-story').locator('.chatMessageContent a')).toHaveAttribute('href', 'https://news.example.com/story');
});
