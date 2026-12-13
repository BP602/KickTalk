import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';

const { createImageRequestGuard, installImageRequestGuard } =
  createRequire(import.meta.url)('../src/main/services/imageRequestGuard.cjs');

const APP_PAGE = 'file:///opt/KickTalk/resources/app.asar/out/renderer/index.html';
const DEV_URL = 'http://localhost:5173';
const PUBLIC = '93.184.215.14';

const guard = (addresses = {}, { devUrl } = {}) => {
  const resolveHost = vi.fn(async (host) => {
    if (addresses[host] === 'fail') throw new Error('ERR_NAME_NOT_RESOLVED');
    return { endpoints: (addresses[host] ?? [PUBLIC]).map((address) => ({ address })) };
  });
  return { shouldCancel: createImageRequestGuard({ resolveHost, devUrl }), resolveHost };
};
const image = (url, pageUrl = APP_PAGE) => ({ url, resourceType: 'image', webContents: { getURL: () => pageUrl } });

describe('image request guard', () => {
  it('allows https images on public hosts and caches the lookup', async () => {
    const { shouldCancel, resolveHost } = guard();
    await expect(shouldCancel(image('https://files.kick.com/a.webp'))).resolves.toBe(false);
    await expect(shouldCancel(image('https://files.kick.com/b.webp'))).resolves.toBe(false);
    await expect(shouldCancel(image(`https://${PUBLIC}/c.png`))).resolves.toBe(false);
    expect(resolveHost).toHaveBeenCalledTimes(1);
  });

  it('cancels http images, which a changed DNS answer could point anywhere', async () => {
    const { shouldCancel } = guard();
    await expect(shouldCancel(image('http://img.example.com/x.png'))).resolves.toBe(true);
    await expect(shouldCancel(image('http://192.168.1.1/reboot'))).resolves.toBe(true);
  });

  it('cancels private address literals and names that are not registered domains', async () => {
    const { shouldCancel, resolveHost } = guard();
    for (const url of ['https://192.168.1.1/x.png', 'https://10.0.0.5/x.png', 'https://[::1]/x.png',
      'https://127.0.0.1:8443/x.png', 'https://localhost/x.png', 'https://nas.local/x.png', 'https://router/x.png']) {
      await expect(shouldCancel(image(url)), url).resolves.toBe(true);
    }
    expect(resolveHost).not.toHaveBeenCalled();
  });

  it('cancels a registered domain with any private address', async () => {
    const { shouldCancel } = guard({ 'nas.example.com': [PUBLIC, '192.168.1.5'], 'box.example.com': ['::ffff:10.0.0.1'] });
    await expect(shouldCancel(image('https://nas.example.com/x.png'))).resolves.toBe(true);
    await expect(shouldCancel(image('https://box.example.com/x.png'))).resolves.toBe(true);
  });

  it('leaves the request to the connection when the name does not resolve', async () => {
    const { shouldCancel } = guard({ 'proxied.example.com': 'fail' });
    await expect(shouldCancel(image('https://proxied.example.com/x.png'))).resolves.toBe(false);
  });

  it('ignores other resource types and pages that are not the app', async () => {
    const { shouldCancel } = guard();
    await expect(shouldCancel({ ...image('http://192.168.1.1/'), resourceType: 'xhr' })).resolves.toBe(false);
    await expect(shouldCancel(image('http://192.168.1.1/x.png', 'https://kick.com/'))).resolves.toBe(false);
    await expect(shouldCancel({ url: 'http://192.168.1.1/x.png', resourceType: 'image' })).resolves.toBe(false);
  });

  it('in development lets the dev server serve app images and guards the rest', async () => {
    const { shouldCancel } = guard({}, { devUrl: DEV_URL });
    await expect(shouldCancel(image(`${DEV_URL}/assets/logo.png`, `${DEV_URL}/`))).resolves.toBe(false);
    await expect(shouldCancel(image('http://192.168.1.1/x.png', `${DEV_URL}/`))).resolves.toBe(true);
  });

  it('installs as the session listener and cancels when the page cannot be read', async () => {
    let listener;
    const session = {
      resolveHost: vi.fn(async () => ({ endpoints: [{ address: PUBLIC }] })),
      webRequest: { onBeforeRequest: (_filter, fn) => { listener = fn; } },
    };
    installImageRequestGuard({ session });
    const decide = (details) => new Promise((resolve) => listener(details, resolve));
    await expect(decide(image('https://files.kick.com/a.webp'))).resolves.toEqual({ cancel: false });
    await expect(decide(image('https://192.168.1.1/x.png'))).resolves.toEqual({ cancel: true });
    const destroyed = { url: 'https://files.kick.com/a.webp', resourceType: 'image', webContents: { getURL: () => { throw new Error('Object has been destroyed'); } } };
    await expect(decide(destroyed)).resolves.toEqual({ cancel: true });
  });
});
