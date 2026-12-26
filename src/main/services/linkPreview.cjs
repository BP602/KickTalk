'use strict';

const { BlockList, isIP } = require('node:net');
const { createRequire } = require('node:module');
const { parse: parseDomain } = require('tldts');
// The mobile entry is the HTML parser without the library's own fetcher (undici); requests go through Electron's net.
// Loaded on the first HTML preview so startup does not pay for the parser (cheerio/parse5). A failed load throws into
// the preview's error handling and is not cached, so later previews retry; a successful load is cached by require.
// createRequire keeps the bundler from hoisting the dependency into a startup require.
let getPreviewFromContent;
const parseHtmlPreview = (input) => {
  if (!getPreviewFromContent) ({ getPreviewFromContent } = createRequire(__filename)('link-preview-js/mobile'));
  return getPreviewFromContent(input);
};

const MAX_URL_LENGTH = 2048;
const MAX_REDIRECTS = 3;
const MAX_HTML_BYTES = 1024 * 1024;
const TIMEOUT_MS = 5000;
const MAX_CACHED = 200;
const MAX_TITLE_LENGTH = 200;
const MAX_SITE_NAME_LENGTH = 100;
const USER_AGENT = 'Mozilla/5.0 (compatible; KickTalk link preview)';

const blocked = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3],
]) blocked.addSubnet(address, prefix, 'ipv4');
// A ::ffff:0:0/96 rule here would also match every IPv4 address (BlockList maps them), so v4-mapped is checked apart.
for (const [address, prefix] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) {
  blocked.addSubnet(address, prefix, 'ipv6');
}

/** True for an address on the public internet: not loopback, private, link-local, shared, multicast or v4-mapped. */
const isPublicAddress = (address) => {
  const family = isIP(address);
  if (family === 6 && address.toLowerCase().startsWith('::ffff:')) return false;
  return family !== 0 && !blocked.check(address, family === 4 ? 'ipv4' : 'ipv6');
};

/** The URL to preview, or null unless it is https on the default port to a registered domain name. */
const previewUrl = (value) => {
  if (typeof value !== 'string' || value.length > MAX_URL_LENGTH) return null;
  const url = URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.port || url.username || url.password) return null;
  if (isIP(url.hostname.replace(/^\[|\]$/g, ''))) return null;
  const { domain, isIcann } = parseDomain(url.hostname);
  return domain && isIcann ? url : null;
};

const header = (headers, name) => {
  const value = headers?.[name];
  return (Array.isArray(value) ? value[0] : value) ?? '';
};

const clip = (value, max) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');

const decode = (body, contentType) => {
  const charset = /charset=([^;]+)/i.exec(contentType)?.[1]?.trim().replace(/^"|"$/g, '');
  try {
    return new TextDecoder(charset || 'utf-8').decode(body);
  } catch {
    return new TextDecoder().decode(body);
  }
};

/**
 * Fetches Open Graph previews for chat links in the main process. Every hop (the link and up to three redirects) must
 * be https to a registered domain whose addresses are all public; cookies are never sent. Only the document head is
 * read, at most 1 MB. Results, including failures (null), are cached per URL, ignoring any fragment.
 */
const createLinkPreviewFetcher = ({ net, resolveHost, timeoutMs = TIMEOUT_MS }) => {
  const cache = new Map();

  const isPublicHost = async (hostname) => {
    const { endpoints } = await resolveHost(hostname);
    return endpoints.length > 0 && endpoints.every(({ address }) => isPublicAddress(address));
  };

  // One request that does not follow redirects: resolves with the redirect target, or the response and its request.
  const open = (url, signal) => new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const request = net.request({ url, redirect: 'manual', credentials: 'omit', useSessionCookies: false });
    request.setHeader('accept', 'text/html,application/xhtml+xml;q=0.9,image/*;q=0.8');
    request.setHeader('user-agent', USER_AGENT);
    signal.addEventListener('abort', () => {
      request.abort();
      reject(signal.reason);
    }, { once: true });
    request.on('redirect', (_status, _method, redirectUrl) => {
      request.abort();
      resolve({ redirectUrl });
    });
    request.on('response', (response) => resolve({ response, request }));
    request.on('error', reject);
    request.end();
  });

  const readHead = (response, request, signal) => new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const finish = () => resolve(Buffer.concat(chunks, size));
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    response.on('data', (chunk) => {
      chunks.push(chunk);
      size += chunk.length;
      if (size >= MAX_HTML_BYTES || chunk.includes('</head>') || chunk.includes('</HEAD>')) {
        request.abort();
        finish();
      }
    });
    response.on('end', finish);
    response.on('aborted', finish);
    response.on('error', reject);
  });

  const previewOf = async (url, response, request, signal) => {
    const contentType = header(response.headers, 'content-type').toLowerCase();
    const isHtml = /^(text\/html|application\/xhtml\+xml)\b/.test(contentType);
    if (response.statusCode < 200 || response.statusCode > 299 || !isHtml) {
      request.abort();
      return response.statusCode === 200 && contentType.startsWith('image/') ? { kind: 'image', url: url.href } : null;
    }
    const page = await parseHtmlPreview({
      url: url.href,
      headers: { 'content-type': contentType },
      data: decode(await readHead(response, request, signal), contentType),
    });
    const title = clip(page.title, MAX_TITLE_LENGTH);
    // The renderer loads the image itself: no address literals, ports or unregistered names such as .local.
    const image = page.images?.map(previewUrl).find(Boolean)?.href ?? null;
    if (!title && !image) return null;
    return { kind: 'page', title, siteName: clip(page.siteName, MAX_SITE_NAME_LENGTH), image };
  };

  const fetchPreview = async (url) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Link preview timed out')), timeoutMs);
    try {
      for (let redirects = 0; url; redirects += 1) {
        if (!(await isPublicHost(url.hostname))) return null;
        const { redirectUrl, response, request } = await open(url.href, controller.signal);
        if (!redirectUrl) return await previewOf(url, response, request, controller.signal);
        url = redirects < MAX_REDIRECTS ? previewUrl(new URL(redirectUrl, url).href) : null;
      }
      return null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    /** Resolves with { kind: 'page', title, siteName, image }, { kind: 'image', url }, or null. */
    get(value) {
      const url = previewUrl(value);
      if (!url) return Promise.resolve(null);
      // Fragments identify positions in a document, not different HTTP resources.
      const href = url.href;
      url.hash = '';
      const key = url.href;
      let preview = cache.get(key);
      if (preview) cache.delete(key);
      else preview = fetchPreview(url);
      cache.set(key, preview);
      if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value);
      if (key === href) return preview;
      // Preserve direct image fragments; a redirect supplies its own target URL.
      return preview.then((result) =>
        result?.kind === 'image' && result.url === key ? { ...result, url: href } : result
      );
    },
  };
};

module.exports = { createLinkPreviewFetcher, isPublicAddress, previewUrl };
