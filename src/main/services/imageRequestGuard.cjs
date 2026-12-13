'use strict';

const { isIP } = require('node:net');
const { parse: parseDomain } = require('tldts');
const { isPublicAddress } = require('./linkPreview.cjs');

const LOOKUP_TTL_MS = 60_000;
const MAX_LOOKUPS = 500;

/**
 * Keeps the app's own pages from loading images off the local network. Link previews show images from URLs that chat
 * links supply, and an image host can redirect anywhere; every hop is a request of its own. An image must be https
 * (so a host that changes its DNS answer still needs a valid certificate), and its host a public address or a
 * registered domain whose addresses are all public. Other requests, and pages that are not the app's, pass.
 */
const createImageRequestGuard = ({ resolveHost, devUrl }) => {
  const lookups = new Map();

  const resolvesPublic = (hostname) => {
    const cached = lookups.get(hostname);
    if (cached && Date.now() - cached.at < LOOKUP_TTL_MS) return cached.result;
    if (lookups.size >= MAX_LOOKUPS) lookups.clear();
    // No answer: a direct connection fails as well, and behind a proxy only the certificate check applies.
    const result = resolveHost(hostname).then(
      ({ endpoints }) => endpoints.every(({ address }) => isPublicAddress(address)),
      () => true,
    );
    lookups.set(hostname, { at: Date.now(), result });
    return result;
  };

  const isAppPage = (pageUrl) => pageUrl.startsWith('file:') || Boolean(devUrl && pageUrl.startsWith(devUrl));

  /** Resolves true when an Electron onBeforeRequest request must be cancelled. */
  return async ({ url, resourceType, webContents }) => {
    if (resourceType !== 'image') return false;
    const pageUrl = webContents?.getURL() ?? '';
    if (!isAppPage(pageUrl)) return false;
    const request = new URL(url);
    // The dev server serves the app's own assets over http.
    if (devUrl && request.origin === new URL(devUrl).origin) return false;
    if (request.protocol !== 'https:') return true;
    const address = request.hostname.replace(/^\[|\]$/g, '');
    if (isIP(address)) return !isPublicAddress(address);
    const { domain, isIcann } = parseDomain(request.hostname);
    if (!domain || !isIcann) return true;
    return !(await resolvesPublic(request.hostname));
  };
};

/** Installs the guard as the session's onBeforeRequest listener; Electron keeps one listener per session. */
const installImageRequestGuard = ({ session, devUrl, resolveHost = (host) => session.resolveHost(host) }) => {
  const shouldCancel = createImageRequestGuard({ resolveHost, devUrl });
  session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
    shouldCancel(details).then((cancel) => callback({ cancel }), () => callback({ cancel: true }));
  });
};

module.exports = { createImageRequestGuard, installImageRequestGuard };
