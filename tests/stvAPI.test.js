import { beforeEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';
import * as stv from '../utils/services/seventv/stvAPI';

vi.mock('axios', () => ({ default: { get: vi.fn(), post: vi.fn() } }));

const owner = { id: 'owner' };
const file = { name: '1x.webp', width: 32 };
const rawEmote = { id: 'emote', actor_id: 'actor', flags: 1, name: 'Alias', timestamp: 42,
  data: { name: 'Original', owner, host: { files: [file] } } };
const globalData = { id: 'global', name: 'Global', emote_count: 1, capacity: 100, emotes: [rawEmote] };
const channelData = { ...globalData, id: 'channel', name: 'Channel', owner };
const formattedEmote = (type) => ({ id: 'emote', actor_id: 'actor', flags: 1, name: 'Alias',
  alias: 'Original', owner, file, added_timestamp: 42, platform: '7tv', type });
const globalSets = [{ setInfo: { id: 'global', name: 'Global', emote_count: 1, capacity: 100 },
  emotes: [formattedEmote('global')], type: 'global' }];
const allSets = [...globalSets, { setInfo: { id: 'channel', name: 'Channel', owner, emote_count: 1, capacity: 100 },
  user: { id: 'user' }, emotes: [formattedEmote('channel')], type: 'channel' }];
const queueSuccess = () => axios.get.mockResolvedValueOnce({ status: 200, data: globalData })
  .mockResolvedValueOnce({ status: 200, data: { emote_set: channelData, user: { id: 'user' } } });

beforeEach(() => {
  axios.get.mockReset();
  axios.post.mockReset();
});

describe('sendUserPresence', () => {
  it('keeps the passive payload and bounds the request with an abort signal', async () => {
    axios.post.mockResolvedValueOnce({ status: 200, data: {}, headers: {} });
    const controller = new AbortController();
    await expect(stv.sendUserPresence('stv1', '123', controller.signal)).resolves.toEqual({ status: 200, retryAfter: undefined });
    const [, body, config] = axios.post.mock.calls.at(-1);
    expect(body).toEqual({ kind: 1, passive: true, session_id: undefined, data: { platform: 'KICK', id: '123' } });
    expect(config.timeout).toBe(10_000);
    expect(config.signal).toBe(controller.signal);
  });

  it('surfaces a 429 with Retry-After instead of throwing', async () => {
    axios.post.mockResolvedValueOnce({ status: 429, data: {}, headers: { 'retry-after': '30' } });
    await expect(stv.sendUserPresence('stv1', '123')).resolves.toEqual({ status: 429, retryAfter: '30' });
  });

  it('returns null for transport failures and aborted requests', async () => {
    axios.post.mockRejectedValueOnce(new Error('offline'));
    await expect(stv.sendUserPresence('stv1', '123')).resolves.toBeNull();
    const controller = new AbortController();
    controller.abort();
    axios.post.mockRejectedValueOnce(new Error('aborted'));
    await expect(stv.sendUserPresence('stv1', '123', controller.signal)).resolves.toBeNull();
  });
});

describe('7TV channel emote producer results', () => {
  it('exposes successful formatted sets while preserving the legacy value', async () => {
    queueSuccess();
    await expect(stv.getChannelEmotesResult(123)).resolves.toEqual({ emotes: allSets });
    queueSuccess();
    await expect(stv.getChannelEmotes(123)).resolves.toEqual(allSets);
  });

  it.each([
    ['global 503 rejection', 'global', { response: { status: 503 } }, [], true],
    ['global 404 rejection', 'global', { response: { status: 404 } }, [], true],
    ['channel 500 rejection', 'channel', { response: { status: 500 } }, globalSets, true],
    ['channel 404 rejection', 'channel', { response: { status: 404 } }, globalSets, false],
  ])('preserves fallback values and reports %s', async (_name, phase, error, expected, failed) => {
    const queue = () => {
      if (phase === 'channel') axios.get.mockResolvedValueOnce({ status: 200, data: globalData });
      axios.get.mockRejectedValueOnce(error);
    };
    queue();
    const result = await stv.getChannelEmotesResult(123);
    expect(result).toEqual(failed ? { emotes: expected, failure: { error } } : { emotes: expected });
    if (failed) expect(result.failure.error).toBe(error);
    queue();
    await expect(stv.getChannelEmotes(123)).resolves.toEqual(expected);
  });

  it.each([404, 500])('reports resolved channel %s as failure, unlike a rejected 404', async (status) => {
    const queue = () => axios.get.mockResolvedValueOnce({ status: 200, data: globalData })
      .mockResolvedValueOnce({ status, data: {} });
    queue();
    await expect(stv.getChannelEmotesResult(123)).resolves.toEqual({ emotes: globalSets, failure: { status } });
    queue();
    await expect(stv.getChannelEmotes(123)).resolves.toEqual(globalSets);
  });

  it('returns the global emotes with a failure when a channel emote is malformed', async () => {
    const queue = () => axios.get.mockResolvedValueOnce({ status: 200, data: globalData })
      .mockResolvedValueOnce({ status: 200, data: {
        emote_set: { ...channelData, emotes: [{ id: 'malformed', actor_id: 'actor', flags: 1, name: 'Bad', timestamp: 1 }] },
        user: { id: 'user' },
      } });
    queue();
    const result = await stv.getChannelEmotesResult(123);
    expect(result.emotes).toEqual(globalSets);
    expect(result.failure.error).toBeInstanceOf(TypeError);
    queue();
    await expect(stv.getChannelEmotes(123)).resolves.toEqual(globalSets);
  });

  it('retains the real status when a resolved global response fails', async () => {
    axios.get.mockResolvedValueOnce({ status: 503 });
    const result = await stv.getChannelEmotesResult(123);
    expect(result.emotes).toEqual([]);
    expect(result.failure.error).toBeInstanceOf(Error);
    expect(result.failure.error.response.status).toBe(503);
    axios.get.mockResolvedValueOnce({ status: 503 });
    await expect(stv.getChannelEmotes(123)).resolves.toEqual([]);
  });

  it.each([globalData, undefined])('treats a channel without a set as success and preserves even undefined globals', async (data) => {
    const queue = () => axios.get.mockResolvedValueOnce({ status: 200, data })
      .mockResolvedValueOnce({ status: 200, data: {} });
    const expected = data ? globalSets : undefined;
    queue();
    await expect(stv.getChannelEmotesResult(123)).resolves.toEqual({ emotes: expected });
    queue();
    await expect(stv.getChannelEmotes(123)).resolves.toEqual(expected);
  });
});

describe('7TV global emote initialization scope', () => {
  const GLOBAL_URL = 'https://7tv.io/v3/emote-sets/global';
  const globalCalls = () => axios.get.mock.calls.filter(([url]) => url === GLOBAL_URL);
  const routeChannels = (data = globalData) => axios.get.mockImplementation(async (url) => {
    if (url === GLOBAL_URL) return { status: 200, data };
    return { status: 200, data: { emote_set: channelData, user: { id: 'user' } } };
  });

  it('shares one frozen global read per scope while isolating channel and platform results', async () => {
    routeChannels();
    const loadGlobalEmotes = stv.createGlobalEmoteLoader();
    const kick = await stv.getChannelEmotesResult(1, 'kick', { loadGlobalEmotes });
    const twitch = await stv.getChannelEmotesResult(2, 'twitch', { loadGlobalEmotes });
    expect(axios.get.mock.calls.map(([url]) => url)).toEqual([
      GLOBAL_URL,
      'https://7tv.io/v3/users/kick/1',
      'https://7tv.io/v3/users/twitch/2',
    ]);
    expect(kick).toEqual({ emotes: allSets });
    expect(twitch).toEqual({ emotes: allSets });
    expect(kick.emotes[0]).toBe(twitch.emotes[0]);
    expect(kick.emotes[0].emotes[0]).toBe(twitch.emotes[0].emotes[0]);
    expect(kick.emotes[0].emotes[0].owner).toBe(twitch.emotes[0].emotes[0].owner);
    expect(Object.isFrozen(kick.emotes[0])).toBe(true);
    expect(Object.isFrozen(kick.emotes[0].setInfo)).toBe(true);
    expect(Object.isFrozen(kick.emotes[0].emotes)).toBe(true);
    expect(Object.isFrozen(kick.emotes[0].emotes[0])).toBe(true);
    expect(kick.emotes[1]).not.toBe(twitch.emotes[1]);
    expect(kick.emotes[1].emotes[0]).not.toBe(twitch.emotes[1].emotes[0]);
    expect(() => { kick.emotes[0].emotes[0].name = 'mutated'; }).toThrow(TypeError);
    expect(() => { kick.emotes[0].setInfo.name = 'mutated-set'; }).toThrow(TypeError);
    expect(twitch.emotes[0].emotes[0]).toEqual(formattedEmote('global'));
    expect(twitch.emotes[0].setInfo.name).toBe('Global');
  });

  it('shares the same frozen global set across 50 rooms and keeps refreshed globals separate', async () => {
    routeChannels();
    const loadGlobalEmotes = stv.createGlobalEmoteLoader();
    const results = await Promise.all(Array.from({ length: 50 }, (_, i) =>
      stv.getChannelEmotesResult(i + 1, 'kick', { loadGlobalEmotes })));
    const globals = new Set(results.map((result) => result.emotes[0]));
    expect(globals.size).toBe(1);
    const globalSet = results[0].emotes[0];
    expect(results.every((result) => result.emotes[0].emotes[0] === globalSet.emotes[0])).toBe(true);
    expect(new Set(results.map((result) => result.emotes[1])).size).toBe(50);
    expect(globalCalls()).toHaveLength(1);

    routeChannels({ ...globalData, id: 'global-v2', name: 'Global v2' });
    const refreshed = await stv.getChannelEmotesResult(1, 'kick');
    expect(refreshed.emotes[0]).not.toBe(globalSet);
    expect(refreshed.emotes[0].setInfo.id).toBe('global-v2');
    expect(globalSet.setInfo.id).toBe('global');
    expect(Object.isFrozen(refreshed.emotes[0])).toBe(true);
  });

  it('releases a failed shared global read so the next call retries and recovers', async () => {
    const error = { response: { status: 503 } };
    axios.get.mockRejectedValueOnce(error);
    routeChannels();
    const loadGlobalEmotes = stv.createGlobalEmoteLoader();
    await expect(stv.getChannelEmotesResult(123, 'kick', { loadGlobalEmotes }))
      .resolves.toEqual({ emotes: [], failure: { error } });
    expect(globalCalls()).toHaveLength(1);
    expect(axios.get).toHaveBeenCalledTimes(2);
    await expect(stv.getChannelEmotesResult(123, 'kick', { loadGlobalEmotes }))
      .resolves.toEqual({ emotes: allSets });
    expect(globalCalls()).toHaveLength(2);
    expect(axios.get).toHaveBeenCalledTimes(4);
  });

  it('starts the channel read while the shared global read is still pending', async () => {
    let releaseGlobal;
    const globalGate = new Promise((resolve) => { releaseGlobal = resolve; });
    axios.get.mockImplementation(async (url) => {
      if (url === GLOBAL_URL) {
        await globalGate;
        return { status: 200, data: globalData };
      }
      return { status: 200, data: { emote_set: channelData, user: { id: 'user' } } };
    });
    const pending = stv.getChannelEmotesResult(123, 'kick', { loadGlobalEmotes: stv.createGlobalEmoteLoader() });
    await Promise.resolve();
    expect(axios.get.mock.calls.map(([url]) => url)).toEqual([
      GLOBAL_URL,
      'https://7tv.io/v3/users/kick/123',
    ]);
    releaseGlobal();
    await expect(pending).resolves.toEqual({ emotes: allSets });
  });

  it('keeps manual reads and new scopes fresh instead of retaining a completed global read', async () => {
    routeChannels(globalData);
    const loadGlobalEmotes = stv.createGlobalEmoteLoader();
    await stv.getChannelEmotesResult(1, 'kick', { loadGlobalEmotes });
    const freshGlobal = { ...globalData, id: 'global-v2', name: 'Global v2' };
    routeChannels(freshGlobal);
    const scopedAgain = await stv.getChannelEmotesResult(2, 'kick', { loadGlobalEmotes });
    expect(scopedAgain.emotes[0].setInfo.id).toBe('global');
    expect(globalCalls()).toHaveLength(1);
    const manual = await stv.getChannelEmotesResult(1, 'kick');
    expect(manual.emotes[0].setInfo).toMatchObject({ id: 'global-v2', name: 'Global v2' });
    await stv.getChannelEmotesResult(2, 'kick');
    const newScope = stv.createGlobalEmoteLoader();
    await stv.getChannelEmotesResult(3, 'kick', { loadGlobalEmotes: newScope });
    expect(globalCalls()).toHaveLength(4);
  });

  it('keeps a channel failure isolated from the shared global set and retries only that channel', async () => {
    let channelOneStatus = 503;
    axios.get.mockImplementation(async (url) => {
      if (url === GLOBAL_URL) return { status: 200, data: globalData };
      if (url.endsWith('/users/kick/1') && channelOneStatus !== 200) {
        return { status: channelOneStatus, data: {} };
      }
      return { status: 200, data: { emote_set: channelData, user: { id: 'user' } } };
    });
    const loadGlobalEmotes = stv.createGlobalEmoteLoader();
    await expect(stv.getChannelEmotesResult(1, 'kick', { loadGlobalEmotes }))
      .resolves.toEqual({ emotes: globalSets, failure: { status: 503 } });
    await expect(stv.getChannelEmotesResult(2, 'kick', { loadGlobalEmotes }))
      .resolves.toEqual({ emotes: allSets });
    channelOneStatus = 200;
    await expect(stv.getChannelEmotesResult(1, 'kick', { loadGlobalEmotes }))
      .resolves.toEqual({ emotes: allSets });
    expect(globalCalls()).toHaveLength(1);
  });
});
