import { beforeEach, describe, expect, it, vi } from 'vitest';

const http = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('axios', () => ({ default: { get: http.get, post: vi.fn(), delete: vi.fn() } }));

import { getClipInfo } from '../utils/services/kick/kickAPI';
import { linkPreviewsFor } from '../src/renderer/src/utils/linkPreviews';

const CLIP = 'clip_01M9P95ZP6KV5DGCPAPX50P1RH';

describe('linkPreviewsFor', () => {
  it('finds Kick clip links in both URL forms', () => {
    expect(linkPreviewsFor(`look https://kick.com/neutren/clips/${CLIP}`)).toEqual([
      { kind: 'clip', key: CLIP, url: `https://kick.com/neutren/clips/${CLIP}`, clipId: CLIP },
    ]);
    expect(linkPreviewsFor(`https://www.kick.com/neutren?clip=${CLIP}`)).toMatchObject([{ kind: 'clip', clipId: CLIP }]);
  });

  it('previews allowlisted image hosts and nothing else', () => {
    expect(linkPreviewsFor('https://kappalol.com/ySzXKx')).toEqual([
      { kind: 'image', key: 'https://kappalol.com/ySzXKx', url: 'https://kappalol.com/ySzXKx' },
    ]);
    expect(linkPreviewsFor('https://example.com/cat.png https://kappalol.com/ http://kappalol.com/ySzXKx')).toEqual([]);
    expect(linkPreviewsFor('https://kick.com/neutren https://kick.com/neutren/clips/not-a-clip')).toEqual([]);
  });

  it('drops trailing punctuation, repeats and anything past two previews', () => {
    const content = `(https://kappalol.com/a), https://kappalol.com/a. https://kick.com/x/clips/${CLIP}! https://i.imgur.com/b.png`;
    expect(linkPreviewsFor(content).map((preview) => preview.key)).toEqual(['https://kappalol.com/a', CLIP]);
  });

  it('follows the Link Previews setting', () => {
    const content = `https://kappalol.com/a https://kick.com/x/clips/${CLIP} https://www.youtube.com/watch?v=abc`;
    expect(linkPreviewsFor(content, 'off')).toEqual([]);
    expect(linkPreviewsFor(content, 'clips').map(({ kind }) => kind)).toEqual(['clip']);
    expect(linkPreviewsFor(content, 'images').map(({ kind }) => kind)).toEqual(['image', 'clip']);
    expect(linkPreviewsFor(`https://www.youtube.com/watch?v=abc ${content}`, 'full')).toEqual([
      { kind: 'page', key: 'https://www.youtube.com/watch?v=abc', url: 'https://www.youtube.com/watch?v=abc' },
      { kind: 'image', key: 'https://kappalol.com/a', url: 'https://kappalol.com/a' },
    ]);
  });

  it('previews pages only for https links to domain names', () => {
    const links = 'http://news.example.com/a https://192.168.1.1/ https://[::1]/ https://router/ https://example.com:8443/ https://u:p@example.com/';
    expect(linkPreviewsFor(links, 'full')).toEqual([]);
    expect(linkPreviewsFor('https://kick.com/neutren', 'full')).toMatchObject([{ kind: 'page' }]);
  });
});

describe('getClipInfo', () => {
  beforeEach(() => http.get.mockReset());

  it('maps the clip API answer to preview fields', async () => {
    http.get.mockResolvedValue({
      data: {
        clip: {
          title: 'Crash', thumbnail_url: 'https://clips.kick.com/t.webp', duration: 10, views: 380,
          channel: { username: 'neutreN' }, creator: { username: 'd0LAAA' }, category: { name: 'GTA' },
        },
      },
    });
    await expect(getClipInfo(CLIP)).resolves.toEqual({
      id: CLIP, title: 'Crash', thumbnailUrl: 'https://clips.kick.com/t.webp', duration: 10, views: 380,
      channel: 'neutreN', creator: 'd0LAAA', category: 'GTA',
    });
    expect(http.get).toHaveBeenCalledWith(`https://kick.com/api/v2/clips/${CLIP}`);
  });

  it('resolves null for a missing clip or a non-https thumbnail and rejects other failures', async () => {
    http.get.mockRejectedValueOnce(Object.assign(new Error('missing'), { response: { status: 404 } }));
    await expect(getClipInfo(CLIP)).resolves.toBeNull();
    http.get.mockResolvedValueOnce({ data: { clip: { thumbnail_url: 'http://clips.kick.com/t.webp' } } });
    await expect(getClipInfo(CLIP)).resolves.toBeNull();
    http.get.mockRejectedValueOnce(Object.assign(new Error('blocked'), { response: { status: 403 } }));
    await expect(getClipInfo(CLIP)).rejects.toThrow('blocked');
  });

  it('never requests a malformed id', async () => {
    await expect(getClipInfo('../channels/x')).rejects.toThrow(TypeError);
    expect(http.get).not.toHaveBeenCalled();
  });
});
