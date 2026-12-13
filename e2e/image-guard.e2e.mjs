import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { REPO } from '../scripts/lib/isolated-gui-smoke.mjs';
import { expect, test } from './support/fixtures.mjs';

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64',
);

// The isolation entry replaces the app's request listener, so the spec installs the image guard again. Real loopback
// servers witness what is sent. The redirecting server stands in for a public image host: it is the guard's dev-server
// origin, the one http origin app images may use. (Protocol handlers cannot witness this: Electron calls them even
// for requests the listener cancels.)
test('app images cannot reach the local network directly or through a redirect', async ({ app }) => {
  const { electronApp, page } = app;
  const hits = [];
  const lan = http.createServer((req, res) => { hits.push(`lan ${req.url}`); res.end(); });
  const tls = net.createServer((socket) => { hits.push('lan tls connect'); socket.destroy(); });
  const lanPort = await listen(lan);
  const tlsPort = await listen(tls);
  const redirects = {
    '/to-http': `http://127.0.0.1:${lanPort}/redirected`,
    '/to-https': `https://127.0.0.1:${tlsPort}/redirected`,
    '/to-self': '/ok.png',
  };
  const host = http.createServer((req, res) => {
    hits.push(`host ${req.url}`);
    if (redirects[req.url]) res.writeHead(302, { location: redirects[req.url] }).end();
    else res.writeHead(200, { 'content-type': 'image/png' }).end(PNG);
  });
  const hostPort = await listen(host);
  try {
    await expect(page.locator('.chatPageContainer')).toBeVisible();
    await electronApp.evaluate(({ session }, { modulePath, devUrl }) => {
      const { installImageRequestGuard } = process.mainModule.require(modulePath);
      installImageRequestGuard({ session: session.defaultSession, devUrl, resolveHost: async () => ({ endpoints: [] }) });
    }, { modulePath: path.join(REPO, 'src', 'main', 'services', 'imageRequestGuard.cjs'), devUrl: `http://127.0.0.1:${hostPort}` });

    const load = (urls) => page.evaluate((list) => Promise.all(list.map((src) => new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve('load');
      img.onerror = () => resolve('error');
      img.src = src;
    }))), urls);
    const origin = `http://127.0.0.1:${hostPort}`;

    expect(await load([
      `${origin}/ok.png`,
      `${origin}/to-self`,
      `http://127.0.0.1:${lanPort}/direct`,
      `https://127.0.0.1:${tlsPort}/direct`,
      `${origin}/to-http`,
      `${origin}/to-https`,
    ])).toEqual(['load', 'load', 'error', 'error', 'error', 'error']);
    // A fetch is not an image and goes through, so the private servers were reachable.
    await page.evaluate((port) => fetch(`http://127.0.0.1:${port}/fetch`, { mode: 'no-cors' }).catch(() => {}), lanPort);
    await expect.poll(() => hits).toContain('lan /fetch');

    expect(hits.filter((hit) => hit.startsWith('lan'))).toEqual(['lan /fetch']);
    expect(hits).toEqual(expect.arrayContaining(['host /to-http', 'host /to-https', 'host /to-self', 'host /ok.png']));
  } finally {
    for (const server of [lan, tls, host]) server.close();
  }
});
