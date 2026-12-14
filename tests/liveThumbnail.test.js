import { beforeEach, describe, expect, it, vi } from 'vitest';

const http = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('axios', () => ({ default: { get: http.get, post: vi.fn(), delete: vi.fn() } }));

import { getChannelChatroomInfo, getChannelInfo } from '../utils/services/kick/kickAPI';

const DENIED = 'https://stream.kick.com/thumbnails/livestream/1/thumb0/video_thumbnail/thumb0.jpg';
const WORKING = 'https://images.kick.com/video_thumbnails/synthetic/synthetic/720.webp?versionId=v1';

const v2Channel = (livestream) => ({ slug: 'synthetic', livestream });
const route = ({ v2, v1 }) => http.get.mockImplementation(async (url) => {
  const body = url.includes('/api/v2/') ? v2 : v1;
  if (body instanceof Error) throw body;
  return { data: body };
});

beforeEach(() => {
  http.get.mockReset();
});

describe('live thumbnail source', () => {
  it('replaces the denied v2 thumbnail with the loadable v1 one and keeps other livestream fields', async () => {
    route({
      v2: v2Channel({ id: 1, is_live: true, session_title: 'v2 title', thumbnail: { url: DENIED } }),
      v1: { livestream: { thumbnail: { url: WORKING, responsive: `${WORKING} 1280w` } } },
    });

    const channel = await getChannelChatroomInfo('synthetic');

    expect(channel.livestream.thumbnail.url).toBe(WORKING);
    expect(channel.livestream).toMatchObject({ id: 1, is_live: true, session_title: 'v2 title' });
    expect(http.get.mock.calls.map(([url]) => url)).toContain('https://kick.com/api/v1/channels/synthetic');
  });

  it('drops the denied thumbnail when v1 is unavailable so the card never requests it', async () => {
    route({
      v2: v2Channel({ id: 1, is_live: true, thumbnail: { url: DENIED } }),
      v1: new Error('v1 gone'),
    });

    const channel = await getChannelChatroomInfo('synthetic');

    expect(channel.livestream.thumbnail).toBeNull();
    expect(channel.livestream.id).toBe(1);
  });

  it('keeps a v2 thumbnail on a host that is not denied when v1 is unavailable', async () => {
    route({
      v2: v2Channel({ id: 1, thumbnail: { url: WORKING } }),
      v1: new Error('v1 gone'),
    });

    expect((await getChannelChatroomInfo('synthetic')).livestream.thumbnail.url).toBe(WORKING);
  });

  it('does not query v1 for an offline channel', async () => {
    route({ v2: v2Channel(null), v1: {} });

    expect((await getChannelChatroomInfo('synthetic')).livestream).toBeNull();
    expect(http.get).toHaveBeenCalledTimes(1);
  });

  it('uses the canonical slug for v1 when the room name was written with underscores', async () => {
    http.get.mockImplementation(async (url) => {
      if (url.includes('/api/v2/channels/syn_thetic')) throw new Error('404');
      if (url.includes('/api/v2/')) return { data: { slug: 'syn-thetic', livestream: { thumbnail: { url: DENIED } } } };
      return { data: { livestream: { thumbnail: { url: WORKING } } } };
    });

    const channel = await getChannelChatroomInfo('syn_thetic');

    expect(channel.livestream.thumbnail.url).toBe(WORKING);
    expect(http.get.mock.calls.map(([url]) => url)).toContain('https://kick.com/api/v1/channels/syn-thetic');
  });
});

describe('identity-only channel lookup', () => {
  it('skips v1 and hides the denied thumbnail for a live channel', async () => {
    route({ v2: v2Channel({ id: 1, is_live: true, thumbnail: { url: DENIED } }), v1: { livestream: { thumbnail: { url: WORKING } } } });

    const channel = await getChannelInfo('synthetic', { identityOnly: true });

    expect(channel.livestream.thumbnail).toBeNull();
    expect(channel.livestream.id).toBe(1);
    expect(http.get.mock.calls.map(([url]) => url).some((url) => url.includes('/api/v1/'))).toBe(false);
  });

  it('keeps identityOnly through the underscore retry', async () => {
    http.get.mockImplementation(async (url) => {
      if (url.includes('/api/v1/')) throw new Error('v1 must not be called');
      if (url.endsWith('/synthetic_name')) throw new Error('not found');
      return { data: v2Channel({ id: 2, thumbnail: { url: DENIED } }) };
    });

    const channel = await getChannelInfo('synthetic_name', { identityOnly: true });

    expect(channel.livestream.thumbnail).toBeNull();
    expect(http.get.mock.calls.map(([url]) => url)).toEqual([
      'https://kick.com/api/v2/channels/synthetic_name',
      'https://kick.com/api/v2/channels/synthetic-name',
    ]);
  });

  it('leaves ordinary lookup unchanged and still queries v1', async () => {
    route({ v2: v2Channel({ id: 1, thumbnail: { url: DENIED } }), v1: { livestream: { thumbnail: { url: WORKING } } } });

    const channel = await getChannelInfo('synthetic');

    expect(channel.livestream.thumbnail.url).toBe(WORKING);
  });
});

describe('add-channel live thumbnail source', () => {
  it('returns the loadable v1 thumbnail for a live channel instead of the denied v2 one', async () => {
    route({
      v2: v2Channel({ id: 1, is_live: true, thumbnail: { url: DENIED } }),
      v1: { livestream: { thumbnail: { url: WORKING } } },
    });

    const channel = await getChannelInfo('synthetic');

    expect(channel.livestream.thumbnail.url).toBe(WORKING);
    expect(channel.livestream.id).toBe(1);
    expect(http.get.mock.calls.map(([url]) => url)).toContain('https://kick.com/api/v1/channels/synthetic');
  });

  it('drops the denied thumbnail when v1 is unavailable', async () => {
    route({
      v2: v2Channel({ id: 1, is_live: true, thumbnail: { url: DENIED } }),
      v1: new Error('v1 gone'),
    });

    const channel = await getChannelInfo('synthetic');

    expect(channel.livestream.thumbnail).toBeNull();
    expect(channel.livestream.id).toBe(1);
  });

  it('leaves an offline channel untouched and makes no v1 request', async () => {
    route({ v2: v2Channel(null), v1: {} });

    expect((await getChannelInfo('synthetic')).livestream).toBeNull();
    expect(http.get).toHaveBeenCalledTimes(1);
  });

  it('uses the hyphenated slug for both the v2 retry and the v1 thumbnail lookup', async () => {
    http.get.mockImplementation(async (url) => {
      if (url.includes('/api/v2/channels/syn_thetic')) throw new Error('404');
      if (url.includes('/api/v2/')) return { data: { slug: 'syn-thetic', livestream: { thumbnail: { url: DENIED } } } };
      return { data: { livestream: { thumbnail: { url: WORKING } } } };
    });

    const channel = await getChannelInfo('syn_thetic');

    expect(channel.livestream.thumbnail.url).toBe(WORKING);
    expect(http.get.mock.calls.map(([url]) => url)).toContain('https://kick.com/api/v1/channels/syn-thetic');
    expect(http.get.mock.calls.map(([url]) => url)).not.toContain('https://kick.com/api/v1/channels/syn_thetic');
  });
});
