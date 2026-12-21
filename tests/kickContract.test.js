import { createServer } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SPEC,
  compareChannelShapes,
  formatReport,
  runContractCheck,
  validateShape,
} from '../scripts/lib/kick-contract.mjs';

const ORIGIN = 'https://kick.test';
const GOOD_IMAGE = 'https://images.kick.test/ok.webp';
const DENIED_THUMBNAIL = 'https://stream.kick.com/thumbnails/livestream_1/thumbnail.jpg';

const channelV2 = (overrides = {}) => ({
  id: 10,
  user_id: 20,
  slug: 'synthetic',
  user: { id: 20, username: 'Synthetic', profile_pic: GOOD_IMAGE },
  banner_image: { url: GOOD_IMAGE },
  chatroom: { id: 30, chat_mode: 'public', followers_mode: false },
  subscriber_badges: [{ months: 1, badge_image: { src: GOOD_IMAGE } }],
  verified: true,
  followers_count: 5,
  livestream: {
    id: 40,
    is_live: true,
    viewer_count: 7,
    session_title: 'synthetic title',
    created_at: '2026-01-01T00:00:00Z',
    thumbnail: { url: DENIED_THUMBNAIL },
  },
  ...overrides,
});

const channelV1 = (thumbnailUrl) => ({
  id: 10,
  followersCount: 5,
  verified: { id: 1 },
  livestream: thumbnailUrl ? { thumbnail: { url: thumbnailUrl } } : null,
});

const emotes = [
  { id: 10, name: null, slug: 'synthetic', user: { profile_pic: GOOD_IMAGE }, emotes: [{ id: 99, name: 'Kappa', subscribers_only: false }] },
  { id: 'Global', name: 'Global', slug: null, user: null, emotes: [] },
];

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
const image = (status = 200, type = 'image/webp') => new Response(status === 200 ? 'x' : '<Error/>', { status, headers: { 'content-type': type } });

// Serves `routes` (`origin+path` without query) and records every call.
const fakeFetch = (routes) => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    const route = routes[String(url).split('?')[0]];
    if (!route) return new Response('missing', { status: 404 });
    return typeof route === 'function' ? route(init) : route.clone();
  };
  return { fetch, calls };
};

const baseRoutes = (v2, v1Thumbnail) => ({
  [`${ORIGIN}/api/v2/channels/synthetic`]: json(v2),
  [`${ORIGIN}/api/v1/channels/synthetic`]: json(channelV1(v1Thumbnail)),
  [`${ORIGIN}/emotes/synthetic`]: json(emotes),
  [GOOD_IMAGE]: image(),
  'https://files.kick.com/emotes/99/fullsize': image(200, 'image/gif'),
});

const run = (routes, options = {}) => {
  const { fetch, calls } = fakeFetch(routes);
  const report = runContractCheck({ channels: ['synthetic'], origin: ORIGIN, fetch, delayMs: 0, ...options });
  return report.then((result) => ({ result, calls }));
};

describe('livestream thumbnail regression (v2 points at stream.kick.com and answers 403)', () => {
  it('fails the run and names the 403 when nothing replaces the thumbnail', async () => {
    const { result } = await run({
      ...baseRoutes(channelV2(), null),
      [DENIED_THUMBNAIL]: image(403, 'application/xml'),
    });

    const finding = result.channels[0].findings.find((f) => f.path === 'livestream.thumbnail.url');
    expect(finding).toMatchObject({ level: 'fail', endpoint: 'channelV2' });
    expect(finding.mitigated).toBeUndefined();
    expect(finding.actual).toBe('HTTP 403 application/xml');
    expect(finding.url).toBe(DENIED_THUMBNAIL);
    expect(result.summary).toMatchObject({ failed: true, unmitigated: 1, mitigated: 0 });
    expect(formatReport(result)).toMatch(/FAIL channel v2 livestream\.thumbnail\.url[\s\S]*\+ HTTP 403 application\/xml/);
  });

  it('still reports the 403 as a failure when the v1 thumbnail loads, marked mitigated', async () => {
    const v1Thumbnail = 'https://images.kick.test/thumb.jpg';
    const { result } = await run({
      ...baseRoutes(channelV2(), v1Thumbnail),
      [DENIED_THUMBNAIL]: image(403, 'application/xml'),
      [v1Thumbnail]: image(200, 'image/jpeg'),
    });

    const finding = result.channels[0].findings.find((f) => f.path === 'livestream.thumbnail.url');
    expect(finding.mitigated).toBe(true);
    expect(result.summary).toMatchObject({ failed: true, unmitigated: 0, mitigated: 1 });
    expect(formatReport(result)).toContain('MITIGATED channel v2 livestream.thumbnail.url');
  });

  it('exits clean for mitigated failures only when asked', async () => {
    const v1Thumbnail = 'https://images.kick.test/thumb.jpg';
    const routes = {
      ...baseRoutes(channelV2(), v1Thumbnail),
      [DENIED_THUMBNAIL]: image(403, 'application/xml'),
      [v1Thumbnail]: image(200, 'image/jpeg'),
    };
    expect((await run(routes, { allowMitigated: true })).result.summary.failed).toBe(false);
  });

  it('does not report a fixed thumbnail', async () => {
    const { result } = await run({ ...baseRoutes(channelV2({ livestream: { ...channelV2().livestream, thumbnail: { url: GOOD_IMAGE } } }), null) });
    expect(result.channels[0].findings).toEqual([]);
    expect(result.summary).toMatchObject({ failed: false, live: 1 });
  });

  it('warns, without failing, when a live channel carries no thumbnail URL anywhere', async () => {
    const live = { ...channelV2().livestream, thumbnail: null };
    const { result } = await run(baseRoutes(channelV2({ livestream: live }), null));
    expect(result.summary).toMatchObject({ failed: false, live: 1 });
    expect(result.summary.warnings).toEqual([expect.stringContaining('neither v2 nor v1 carries a thumbnail URL')]);
  });

  it('falls back from a refused HEAD to GET before judging an image', async () => {
    const methods = [];
    const { result } = await run({
      ...baseRoutes(channelV2({ livestream: null }), null),
      [GOOD_IMAGE]: (init) => {
        methods.push(init.method);
        return init.method === 'HEAD' ? image(405, 'text/plain') : image();
      },
    });
    expect(result.channels[0].findings).toEqual([]);
    expect(methods).toEqual(['HEAD', 'GET']);
  });
});

describe('shape and response checks', () => {
  it('reports missing and mistyped fields the app reads against the expected type', async () => {
    const v2 = channelV2({ livestream: null });
    delete v2.user_id;
    v2.chatroom = { id: '30', chat_mode: 'public', followers_mode: false };
    const { result } = await run(baseRoutes(v2, null));

    const byPath = Object.fromEntries(result.channels[0].findings.map((f) => [f.path, f]));
    expect(byPath.user_id).toMatchObject({ expected: 'number', actual: 'absent' });
    expect(byPath['chatroom.id']).toMatchObject({ expected: 'number', actual: 'string' });
    expect(Object.keys(byPath)).toHaveLength(2);
    expect(result.summary.failed).toBe(true);
  });

  it('accepts an offline channel and warns that live fields went unchecked', async () => {
    const { result } = await run(baseRoutes(channelV2({ livestream: null }), null));
    expect(result.summary).toMatchObject({ failed: false, live: 0 });
    expect(result.summary.warnings).toHaveLength(1);
    expect((await run(baseRoutes(channelV2({ livestream: null }), null), { requireLive: true })).result.summary.failed).toBe(true);
  });

  it('reports a non-200 endpoint and skips its shape check', async () => {
    const { result } = await run({ ...baseRoutes(channelV2(), null), [`${ORIGIN}/api/v2/channels/synthetic`]: json({ message: 'denied' }, 403) });
    expect(result.channels[0].findings[0]).toMatchObject({ endpoint: 'channelV2', path: '(response)', actual: 'HTTP 403' });
    expect(result.summary.failed).toBe(true);
  });

  it('reports an image served with a non-image content type', async () => {
    const { result } = await run({ ...baseRoutes(channelV2({ livestream: null }), null), [GOOD_IMAGE]: image(200, 'text/html') });
    expect(result.channels[0].findings.map((f) => f.actual)).toContain('content-type text/html, not an image');
  });

  it('visits each array item and skips children of a null ancestor', () => {
    const { problems } = validateShape(
      { subscriber_badges: [{ months: 1, badge_image: { src: GOOD_IMAGE } }, { months: 'x', badge_image: null }], livestream: null },
      SPEC.channelV2.fields.filter((f) => f.path.startsWith('subscriber_badges') || f.path.startsWith('livestream')),
    );
    expect(problems.map((p) => [p.path, p.actual])).toEqual([
      ['subscriber_badges[1].months', 'string'],
      ['subscriber_badges[1].badge_image', 'null'],
    ]);
  });

  it('notes renamed keys and changed types between v1 and v2', () => {
    expect(compareChannelShapes(channelV1(null), channelV2()).sort()).toEqual([
      '`verified` is object in v1 and boolean in v2',
      'v1 `followersCount` is v2 `followers_count`',
    ]);
  });
});

describe('review regressions', () => {
  it('never echoes an unparseable image value, which can carry a signature', async () => {
    const v2 = channelV2({ livestream: null, user: { id: 20, username: 'S', profile_pic: '/avatars/a.png?sig=SECRET' } });
    const { result } = await run(baseRoutes(v2, null));
    const finding = result.channels[0].findings.find((f) => f.path === 'user.profile_pic');
    expect(finding).toMatchObject({ actual: 'not a URL', url: '<invalid url>' });
    expect(JSON.stringify(result) + formatReport(result)).not.toContain('SECRET');
  });

  it.each([
    ['null', null],
    ['an array', []],
  ])('fails a v2 payload that is %s instead of skipping every field', async (_name, body) => {
    const { result } = await run({ ...baseRoutes(channelV2(), null), [`${ORIGIN}/api/v2/channels/synthetic`]: json(body) });
    expect(result.channels[0].findings).toEqual([expect.objectContaining({ endpoint: 'channelV2', path: '(root)', expected: 'object' })]);
    expect(result.summary.failed).toBe(true);
  });

  it('fails a null entry in a list instead of skipping its fields', async () => {
    const withNullSet = [emotes[0], null];
    const withNullEmote = [{ ...emotes[0], emotes: [null] }];
    const v2 = channelV2({ livestream: null, subscriber_badges: [null] });
    for (const [body, path] of [[withNullSet, 'sets[1]'], [withNullEmote, 'sets[0].emotes[0]']]) {
      const { result } = await run({ ...baseRoutes(v2, null), [`${ORIGIN}/emotes/synthetic`]: json(body) });
      const paths = result.channels[0].findings.map((f) => f.path);
      expect(paths).toContain(path);
      expect(paths).toContain('subscriber_badges[0]');
    }
    const { result } = await run({ ...baseRoutes(channelV2({ livestream: null }), null), [`${ORIGIN}/emotes/synthetic`]: json(null) });
    expect(result.channels[0].findings).toEqual([expect.objectContaining({ path: 'sets', actual: 'null' })]);
  });

  it('asks v1 for the canonical slug from v2, as the app does', async () => {
    const { fetch, calls } = fakeFetch({
      ...baseRoutes(channelV2({ slug: 'canonical-slug', livestream: null }), null),
      [`${ORIGIN}/api/v1/channels/canonical-slug`]: json(channelV1(null)),
    });
    const result = await runContractCheck({ channels: ['synthetic'], origin: ORIGIN, fetch, delayMs: 0 });
    expect(calls.map((c) => c.url)).toContain(`${ORIGIN}/api/v1/channels/canonical-slug`);
    expect(calls.map((c) => c.url)).not.toContain(`${ORIGIN}/api/v1/channels/synthetic`);
    expect(result.channels[0].endpoints.find((e) => e.id === 'channelV1').status).toBe(200);
  });

  it('counts a channel as live only when is_live is true, so --require-live fails on an ended stream', async () => {
    const ended = channelV2({ livestream: { ...channelV2().livestream, is_live: false, thumbnail: { url: GOOD_IMAGE } } });
    const { result } = await run(baseRoutes(ended, null), { requireLive: true });
    expect(result.summary).toMatchObject({ live: 0, failed: true });
    expect(result.channels[0].live).toBe(false);
  });

  it('waits delayMs before every request, including the GET after a refused HEAD', async () => {
    const events = [];
    const { fetch: inner } = fakeFetch({
      ...baseRoutes(channelV2({ livestream: null }), null),
      [GOOD_IMAGE]: (init) => (init.method === 'HEAD' ? image(405, 'text/plain') : image()),
    });
    const fetch = async (url, init) => {
      events.push(`${init.method} ${new URL(url).pathname}`);
      return inner(url, init);
    };
    const sleep = async (ms) => {
      events.push(`sleep ${ms}`);
    };
    await runContractCheck({ channels: ['synthetic'], origin: ORIGIN, fetch, delayMs: 50, sleep });

    const requests = events.filter((e) => !e.startsWith('sleep')).length;
    expect(events.filter((e) => e === 'sleep 50')).toHaveLength(requests - 1);
    expect(events[0]).not.toMatch(/^sleep/);
    const head = events.indexOf('HEAD /ok.webp');
    expect(events.slice(head, head + 3)).toEqual(['HEAD /ok.webp', 'sleep 50', 'GET /ok.webp']);
    for (let i = 1; i < events.length; i++) expect(events[i].startsWith('sleep') || events[i - 1].startsWith('sleep')).toBe(true);
  });
});

describe('what a request carries', () => {
  it('sends only Accept and User-Agent, with credentials omitted', async () => {
    const { calls } = await run(baseRoutes(channelV2(), null));
    expect(calls.length).toBeGreaterThan(5);
    for (const { init } of calls) {
      expect(Object.keys(init.headers).sort()).toEqual(['Accept', 'User-Agent']);
      expect(init.credentials).toBe('omit');
    }
  });

  describe('over loopback HTTP with the real fetch', () => {
    let server;
    afterEach(() => new Promise((resolve) => server?.close(resolve)));

    it('sends no cookie or authorization header and requests one URL at a time', async () => {
      const seen = [];
      let inFlight = 0;
      let overlap = false;
      server = createServer((req, res) => {
        seen.push({ url: req.url, headers: req.headers });
        if (++inFlight > 1) overlap = true;
        setTimeout(() => {
          inFlight--;
          const offline = { ...channelV2({ livestream: null }), user: { id: 1, username: 'S', profile_pic: null }, banner_image: null, subscriber_badges: [] };
          const body = req.url.startsWith('/emotes/') ? [] : req.url.startsWith('/api/v1/') ? channelV1(null) : offline;
          res.setHeader('content-type', 'application/json').end(JSON.stringify(body));
        }, 5);
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const origin = `http://127.0.0.1:${server.address().port}`;

      const result = await runContractCheck({ channels: ['synthetic'], origin, delayMs: 0 });

      expect(result.channels[0].findings).toEqual([]);
      expect(seen.map((r) => r.url)).toEqual(['/api/v2/channels/synthetic', '/api/v1/channels/synthetic', '/emotes/synthetic']);
      expect(overlap).toBe(false);
      for (const { headers } of seen) {
        expect(headers.cookie).toBeUndefined();
        expect(headers.authorization).toBeUndefined();
        expect(headers['x-xsrf-token']).toBeUndefined();
      }
    });
  });
});
