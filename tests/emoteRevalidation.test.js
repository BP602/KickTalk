import { createServer } from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { refreshPublicEmotes, revalidatePublicEmotes } from '../utils/services/emoteRevalidation';
import { getKickEmotes } from '../utils/services/kick/kickAPI';
import { createGlobalEmoteLoader, getChannelEmotesResult } from '../utils/services/seventv/stvAPI';

const KICK_EMOTES = '/kick.com/emotes/fixture';
const STV_GLOBAL = '/7tv.io/v3/emote-sets/global';
const stvChannel = (platform, id) => `/7tv.io/v3/users/${platform}/${id}`;
const kickBody = (name) => [{ name: 'Fixture', emotes: [{ name }] }];
const kickSets = (name) => [{ name: 'Fixture', emotes: [{ name, platform: 'kick' }] }];
const stvSet = (id) => ({ id, name: id, emotes: [] });

let server;
let baseUrl;
let routes;
let requests;
let fetches;
let offline;

beforeAll(async () => {
  server = createServer((request, response) => {
    requests.push({ path: request.url, headers: request.headers });
    const [status, body, headers] = routes.get(request.url)?.() ?? [404];
    response.writeHead(status, { 'content-type': 'application/json', ...headers });
    response.end(body === undefined ? undefined : JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  routes = new Map();
  requests = [];
  fetches = [];
  offline = false;
  // Only the browser transport boundary changes here. Node fetch speaks real HTTP to
  // the fixture; it does not pretend to implement Chromium's on-disk HTTP cache.
  vi.stubGlobal('window', {
    fetch: async (target, options) => {
      const { hostname, pathname } = new URL(target);
      const path = `/${hostname}${pathname}`;
      fetches.push({ path, cache: options.cache, credentials: options.credentials });
      if (offline) throw new TypeError('Network unavailable');
      return fetch(`${baseUrl}${path}`, options);
    },
  });
});

afterEach(() => vi.unstubAllGlobals());

describe('public emote HTTP revalidation', () => {
  it.each([
    ['no usable validator', { 'cache-control': 'no-cache' }],
    ['no-store', { 'cache-control': 'no-store', etag: '"fixture"' }],
  ])('accepts a changed startup response with %s without caching it in the service', async (_, headers) => {
    let name = 'Initial';
    routes.set(KICK_EMOTES, () => [200, kickBody(name), headers]);
    await expect(getKickEmotes('fixture', revalidatePublicEmotes)).resolves.toEqual(kickSets('Initial'));
    name = 'Changed';
    await expect(getKickEmotes('fixture', revalidatePublicEmotes)).resolves.toEqual(kickSets('Changed'));
    expect(fetches.map(({ cache }) => cache)).toEqual(['default', 'default']);
    expect(
      requests.map(({ headers: requestHeaders }) => [
        requestHeaders['if-none-match'],
        requestHeaders['if-modified-since'],
      ]),
    ).toEqual([
      [undefined, undefined],
      [undefined, undefined],
    ]);
  });

  it('recovers from a 304 with no cached body via an unconditional read', async () => {
    routes.set(KICK_EMOTES, () =>
      requests.length === 1 ? [304, undefined, { etag: '"fixture-v1"' }] : [200, kickBody('Recovered')],
    );
    await expect(getKickEmotes('fixture', revalidatePublicEmotes)).resolves.toEqual(kickSets('Recovered'));
    expect(fetches.map(({ cache }) => cache)).toEqual(['default', 'reload']);
  });

  it('does not return an old emote set or a successful empty set for an unresolved 304', async () => {
    routes.set(KICK_EMOTES, () => [200, kickBody('Old')]);
    await expect(getKickEmotes('fixture', revalidatePublicEmotes)).resolves.toEqual(kickSets('Old'));
    routes.set(KICK_EMOTES, () => [304]);
    await expect(getKickEmotes('fixture', revalidatePublicEmotes)).rejects.toMatchObject({ response: { status: 304 } });
    await expect(getKickEmotes('fixture', refreshPublicEmotes)).rejects.toMatchObject({ response: { status: 304 } });
    expect(fetches.map(({ cache }) => cache)).toEqual(['default', 'default', 'reload', 'reload']);
    routes.set(KICK_EMOTES, () => [200]);
    await expect(getKickEmotes('fixture', revalidatePublicEmotes)).rejects.toThrow();
  });

  it('leaves offline reads failed and retries the same 7TV scope when the network returns', async () => {
    const loadGlobalEmotes = createGlobalEmoteLoader(revalidatePublicEmotes);
    const load = () => getChannelEmotesResult(5, 'kick', { loadGlobalEmotes, loadEmotes: revalidatePublicEmotes });
    offline = true;
    await expect(load()).resolves.toEqual({ emotes: [], failure: { error: expect.any(TypeError) } });
    offline = false;
    routes.set(STV_GLOBAL, () => [200, stvSet('global')]);
    routes.set(stvChannel('kick', 5), () => [200, { emote_set: stvSet('kick-5') }]);
    const result = await load();
    expect(result.failure).toBeUndefined();
    expect(result.emotes.map(({ setInfo }) => setInfo.id)).toEqual(['global', 'kick-5']);
  });

  it('keeps global, platform and channel identities separate and does not send account credentials', async () => {
    routes.set(STV_GLOBAL, () => [200, stvSet('global')]);
    routes.set(stvChannel('kick', 5), () => [200, { emote_set: stvSet('kick-5') }]);
    routes.set(stvChannel('twitch', 5), () => [200, { emote_set: stvSet('twitch-5') }]);
    const options = {
      loadGlobalEmotes: createGlobalEmoteLoader(revalidatePublicEmotes),
      loadEmotes: revalidatePublicEmotes,
    };
    const ids = async (id, platform) => {
      const result = await getChannelEmotesResult(id, platform, options);
      expect(result.failure).toBeUndefined();
      return result.emotes.map(({ setInfo }) => setInfo.id);
    };
    await expect(ids(5, 'kick')).resolves.toEqual(['global', 'kick-5']);
    await expect(ids('5', 'twitch')).resolves.toEqual(['global', 'twitch-5']);
    await expect(ids(6, 'kick')).resolves.toEqual(['global']); // no linked 7TV account (404)
    expect(fetches.map(({ path, credentials }) => [path, credentials])).toEqual([
      [STV_GLOBAL, 'omit'],
      [stvChannel('kick', 5), 'omit'],
      [stvChannel('twitch', 5), 'omit'],
      [stvChannel('kick', 6), 'omit'],
    ]);
    expect(requests.every(({ headers }) => !headers.cookie && !headers.authorization)).toBe(true);
    await expect(getKickEmotes('../api/v1/user', revalidatePublicEmotes)).rejects.toThrow();
    await expect(getChannelEmotesResult('../private', 'kick', options)).rejects.toThrow();
    expect(requests).toHaveLength(4);
  });

  it('loads Kick emotes by the hyphenated slug fallback and forces a manual update', async () => {
    let version = 'v1';
    const channel = `${KICK_EMOTES}-2`;
    routes.set(channel, () => [200, kickBody(version), { 'cache-control': 'max-age=300', etag: `"${version}"` }]);
    await expect(getKickEmotes('fixture_2', revalidatePublicEmotes)).resolves.toEqual(kickSets('v1'));
    version = 'v2';
    await expect(getKickEmotes('fixture_2', refreshPublicEmotes)).resolves.toEqual(kickSets('v2'));
    expect(fetches.map(({ path, cache }) => [path, cache])).toEqual([
      [`${KICK_EMOTES}_2`, 'default'],
      [channel, 'default'],
      [`${KICK_EMOTES}_2`, 'reload'],
      [channel, 'reload'],
    ]);
  });

  it('forces fresh 7TV global and channel reads despite a populated startup scope', async () => {
    let version = 'v1';
    const channel = stvChannel('kick', 5);
    const headers = () => ({ 'cache-control': 'max-age=300', etag: `"${version}"` });
    routes.set(STV_GLOBAL, () => [200, stvSet(`global-${version}`), headers()]);
    routes.set(channel, () => [200, { emote_set: stvSet(`kick-${version}`) }, headers()]);
    const startup = await getChannelEmotesResult(5, 'kick', {
      loadGlobalEmotes: createGlobalEmoteLoader(revalidatePublicEmotes),
      loadEmotes: revalidatePublicEmotes,
    });
    version = 'v2';
    const refreshed = await getChannelEmotesResult(5, 'kick', { loadEmotes: refreshPublicEmotes });
    expect(startup.emotes.map(({ setInfo }) => setInfo.id)).toEqual(['global-v1', 'kick-v1']);
    expect(refreshed.emotes.map(({ setInfo }) => setInfo.id)).toEqual(['global-v2', 'kick-v2']);
    expect(fetches.map(({ path, cache }) => [path, cache])).toEqual([
      [STV_GLOBAL, 'default'],
      [channel, 'default'],
      [STV_GLOBAL, 'reload'],
      [channel, 'reload'],
    ]);
  });
});
