import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const { createLinkPreviewFetcher, isPublicAddress, previewUrl } =
  createRequire(import.meta.url)('../src/main/services/linkPreview.cjs');

const PUBLIC = '93.184.215.14';
const HTML = 'text/html; charset=utf-8';
const page = (head, rest = '') => `<!doctype html><html><head>${head}</head><body>${rest}</body></html>`;

// Electron's net.request at its public seam: each URL maps to a redirect, a response or no answer.
const fakeNet = (routes) => {
  const requests = [];
  const net = {
    request({ url, redirect, credentials }) {
      const request = new EventEmitter();
      const record = { url, redirect, credentials, headers: {}, aborted: false, sentBytes: 0 };
      requests.push(record);
      request.setHeader = (name, value) => { record.headers[name] = value; };
      request.abort = () => { record.aborted = true; };
      request.end = () => setImmediate(() => {
        const route = routes[url];
        if (!route) return;
        if (route.redirect) return request.emit('redirect', 302, 'GET', route.redirect, {});
        const response = new EventEmitter();
        response.statusCode = route.status ?? 200;
        response.headers = { 'content-type': [route.type ?? HTML] };
        request.emit('response', response);
        const chunks = [...(route.chunks ?? [route.body ?? ''])];
        const pump = () => {
          if (record.aborted) return;
          const chunk = chunks.shift();
          if (chunk === undefined) return response.emit('end');
          record.sentBytes += chunk.length;
          response.emit('data', Buffer.from(chunk));
          setImmediate(pump);
        };
        // Like a stream, the body starts after the response handler has run.
        setImmediate(pump);
      });
      return request;
    },
  };
  return { net, requests };
};

const fetcher = (routes, { addresses = {}, timeoutMs } = {}) => {
  const { net, requests } = fakeNet(routes);
  const resolved = [];
  const resolveHost = async (host) => {
    resolved.push(host);
    return { endpoints: (addresses[host] ?? [PUBLIC]).map((address) => ({ address })) };
  };
  return { previews: createLinkPreviewFetcher({ net, resolveHost, timeoutMs }), requests, resolved };
};

describe('previewUrl', () => {
  it('accepts https links to registered domain names only', () => {
    expect(previewUrl('https://www.youtube.com/watch?v=abc')?.href).toBe('https://www.youtube.com/watch?v=abc');
    for (const url of [
      'http://example.com/', 'https://127.0.0.1/', 'https://[::1]/', 'https://0x7f.1/', 'https://localhost/',
      'https://router/', 'https://example.invalidtld/', 'https://example.com:8443/', 'https://u:p@example.com/',
      `https://example.com/${'a'.repeat(2048)}`, 42, null,
    ]) expect(previewUrl(url), String(url)).toBeNull();
  });

  it('treats only public addresses as public', () => {
    expect(isPublicAddress(PUBLIC)).toBe(true);
    expect(isPublicAddress('2606:4700::1111')).toBe(true);
    for (const address of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1',
      '0.0.0.0', '224.0.0.1', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', 'not-an-ip']) {
      expect(isPublicAddress(address), address).toBe(false);
    }
  });
});

describe('createLinkPreviewFetcher', () => {
  it('returns the Open Graph title, site name and an https image without cookies', async () => {
    const { previews, requests } = fetcher({
      'https://news.example.com/story': { body: page(
        '<title>Fallback</title><meta property="og:title" content="  Synthetic\n headline "><meta property="og:site_name" content="Example News"><meta property="og:image" content="/og.png">',
      ) },
    });
    await expect(previews.get('https://news.example.com/story')).resolves.toEqual({
      kind: 'page', title: 'Synthetic headline', siteName: 'Example News', image: 'https://news.example.com/og.png',
    });
    expect(requests[0]).toMatchObject({ redirect: 'manual', credentials: 'omit' });
  });

  it('drops a non-https image and keeps the title', async () => {
    const { previews } = fetcher({
      'https://news.example.com/a': { body: page('<meta property="og:title" content="T"><meta property="og:image" content="http://cdn.example.com/i.png">') },
    });
    await expect(previews.get('https://news.example.com/a')).resolves.toMatchObject({ title: 'T', image: null });
  });

  it('drops an image on an address literal or an unregistered host name', async () => {
    const { previews } = fetcher({
      'https://news.example.com/ip': { body: page('<meta property="og:title" content="T"><meta property="og:image" content="https://10.0.0.5/i.png">') },
      'https://news.example.com/lan': { body: page('<meta property="og:title" content="T"><meta property="og:image" content="https://nas.local/i.png">') },
    });
    await expect(previews.get('https://news.example.com/ip')).resolves.toMatchObject({ title: 'T', image: null });
    await expect(previews.get('https://news.example.com/lan')).resolves.toMatchObject({ title: 'T', image: null });
  });

  it('refuses hosts that resolve to private addresses without requesting them', async () => {
    const { previews, requests } = fetcher(
      { 'https://intranet.example.com/': { body: page('<title>secret</title>') } },
      { addresses: { 'intranet.example.com': [PUBLIC, '10.0.0.5'] } },
    );
    await expect(previews.get('https://intranet.example.com/')).resolves.toBeNull();
    expect(requests).toEqual([]);
  });

  it('follows up to three redirects, checking each target', async () => {
    const chain = {
      'https://a.example.com/': { redirect: 'https://b.example.com/' },
      'https://b.example.com/': { redirect: '/final' },
      'https://b.example.com/final': { body: page('<title>Arrived</title>') },
    };
    const { previews, resolved } = fetcher(chain);
    await expect(previews.get('https://a.example.com/')).resolves.toMatchObject({ title: 'Arrived' });
    expect(resolved).toEqual(['a.example.com', 'b.example.com', 'b.example.com']);

    const tooLong = fetcher({
      'https://r.example.com/1': { redirect: 'https://r.example.com/2' },
      'https://r.example.com/2': { redirect: 'https://r.example.com/3' },
      'https://r.example.com/3': { redirect: 'https://r.example.com/4' },
      'https://r.example.com/4': { redirect: 'https://r.example.com/5' },
      'https://r.example.com/5': { body: page('<title>too far</title>') },
    });
    await expect(tooLong.previews.get('https://r.example.com/1')).resolves.toBeNull();
    expect(tooLong.requests).toHaveLength(4);

    const unsafe = fetcher(
      {
        'https://x.example.com/': { redirect: 'http://x.example.com/' },
        'https://y.example.com/': { redirect: 'https://lan.example.com/' },
        'https://lan.example.com/': { body: page('<title>lan</title>') },
      },
      { addresses: { 'lan.example.com': ['192.168.1.10'] } },
    );
    await expect(unsafe.previews.get('https://x.example.com/')).resolves.toBeNull();
    await expect(unsafe.previews.get('https://y.example.com/')).resolves.toBeNull();
    expect(unsafe.requests.map(({ url }) => url)).toEqual(['https://x.example.com/', 'https://y.example.com/']);
  });

  it('reports an image link as an image without reading it', async () => {
    const { previews, requests } = fetcher({
      'https://img.example.com/cat': { type: 'image/webp', chunks: ['x'.repeat(1000)] },
    });
    await expect(previews.get('https://img.example.com/cat')).resolves.toEqual({ kind: 'image', url: 'https://img.example.com/cat' });
    expect(requests[0]).toMatchObject({ aborted: true, sentBytes: 0 });
  });

  it('stops reading at the end of the head, and after 1 MB without one', async () => {
    const head = fetcher({
      'https://h.example.com/': { chunks: ['<html><head><title>Head</title></head>', ...Array(50).fill('x'.repeat(65536))] },
    });
    await expect(head.previews.get('https://h.example.com/')).resolves.toMatchObject({ title: 'Head' });
    expect(head.requests[0].aborted).toBe(true);
    expect(head.requests[0].sentBytes).toBeLessThan(100);

    const endless = fetcher({
      'https://e.example.com/': { chunks: ['<html><head><title>Big</title>', ...Array(100).fill('x'.repeat(65536))] },
    });
    await expect(endless.previews.get('https://e.example.com/')).resolves.toMatchObject({ title: 'Big' });
    expect(endless.requests[0].sentBytes).toBeGreaterThanOrEqual(1024 * 1024);
    expect(endless.requests[0].sentBytes).toBeLessThan(1024 * 1024 + 65536 + 100);
  });

  it('returns null for errors, other content and pages without a title or image', async () => {
    const { previews } = fetcher({
      'https://s.example.com/404': { status: 404, body: page('<title>Not found</title>') },
      'https://s.example.com/pdf': { type: 'application/pdf', body: '%PDF' },
      'https://s.example.com/bare': { body: page('') },
    });
    await expect(previews.get('https://s.example.com/404')).resolves.toBeNull();
    await expect(previews.get('https://s.example.com/pdf')).resolves.toBeNull();
    await expect(previews.get('https://s.example.com/bare')).resolves.toBeNull();
    await expect(previews.get('http://s.example.com/')).resolves.toBeNull();
  });

  it('gives up on a host that never answers', async () => {
    const { previews, requests } = fetcher({}, { timeoutMs: 20 });
    await expect(previews.get('https://slow.example.com/')).resolves.toBeNull();
    expect(requests[0].aborted).toBe(true);
  });

  it('fetches each URL once', async () => {
    const { previews, requests } = fetcher({ 'https://c.example.com/': { body: page('<title>Once</title>') } });
    await previews.get('https://c.example.com/');
    await expect(previews.get('https://c.example.com/')).resolves.toMatchObject({ title: 'Once' });
    expect(requests).toHaveLength(1);
  });

  it('fetches a document once for many fragment variants without sharing fragments', async () => {
    const { previews, requests } = fetcher({
      'https://doc.example.com/guide': { body: page('<meta property="og:title" content="Guide">') },
    });
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => previews.get(`https://doc.example.com/guide#section-${i}`)),
    );
    expect(results.map((preview) => preview?.title)).toEqual(Array(20).fill('Guide'));
    expect(requests).toHaveLength(1);
  });

  it('keeps distinct query strings in separate cache entries', async () => {
    const { previews, requests } = fetcher({
      'https://search.example.com/page?q=one': { body: page('<meta property="og:title" content="One">') },
      'https://search.example.com/page?q=two': { body: page('<meta property="og:title" content="Two">') },
    });
    await expect(previews.get('https://search.example.com/page?q=one#top')).resolves.toMatchObject({ title: 'One' });
    await expect(previews.get('https://search.example.com/page?q=two#top')).resolves.toMatchObject({ title: 'Two' });
    expect(requests).toHaveLength(2);
  });

  it('keeps each caller fragment on a cached image link without refetching or bleeding', async () => {
    const { previews, requests } = fetcher({
      'https://img.example.com/cat': { type: 'image/png', chunks: ['x'.repeat(100)] },
    });
    const [one, two, bare] = await Promise.all([
      previews.get('https://img.example.com/cat#one'),
      previews.get('https://img.example.com/cat#two'),
      previews.get('https://img.example.com/cat'),
    ]);
    expect(one).toEqual({ kind: 'image', url: 'https://img.example.com/cat#one' });
    expect(two).toEqual({ kind: 'image', url: 'https://img.example.com/cat#two' });
    expect(bare).toEqual({ kind: 'image', url: 'https://img.example.com/cat' });
    await expect(previews.get('https://img.example.com/cat#three')).resolves.toEqual({
      kind: 'image', url: 'https://img.example.com/cat#three',
    });
    expect(requests).toHaveLength(1);
  });

  it('follows a redirect once without adding caller fragments to the target image', async () => {
    const { previews, requests } = fetcher({
      'https://short.example.com/pic': { redirect: 'https://img.example.com/cat' },
      'https://img.example.com/cat': { type: 'image/png', chunks: ['x'.repeat(100)] },
    });
    const [one, two] = await Promise.all([
      previews.get('https://short.example.com/pic#one'),
      previews.get('https://short.example.com/pic#two'),
    ]);
    expect(one).toEqual({ kind: 'image', url: 'https://img.example.com/cat' });
    expect(two).toEqual(one);
    expect(requests.map(({ url }) => url)).toEqual(['https://short.example.com/pic', 'https://img.example.com/cat']);
  });

  it('keeps a redirect target fragment instead of a caller fragment', async () => {
    const { previews } = fetcher({
      'https://short.example.com/pic': { redirect: 'https://img.example.com/cat#redirected' },
      'https://img.example.com/cat#redirected': { type: 'image/png', chunks: ['x'.repeat(100)] },
    });
    const [one, two] = await Promise.all([
      previews.get('https://short.example.com/pic#one'),
      previews.get('https://short.example.com/pic#two'),
    ]);
    expect(one).toEqual({ kind: 'image', url: 'https://img.example.com/cat#redirected' });
    expect(two).toEqual({ kind: 'image', url: 'https://img.example.com/cat#redirected' });
  });
});
