// @covers OSLINK-02
/**
 * One navigation, one request on the server, with the shipped service worker in
 * control. The worker turns navigation preload on: a navigation it does not answer
 * with that response is sent twice. Counted on a server of this spec, because the
 * preload is out of reach of `page.route` and of the page's own view of the network.
 */
import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

test.use({ serviceWorkers: 'allow', acceptDownloads: true });

const WORKER = readFileSync(join(__dirname, '../../client/public/sw.js'), 'utf8');
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const ZIP = Buffer.alloc(3_000_000, 'topics');

interface CountingServer { origin: string; seen: string[]; build: string; finishSlow: () => void; stop: () => Promise<void>; restart: () => Promise<void> }

async function startServer(): Promise<CountingServer> {
  let slow: ServerResponse | undefined;
  const state = { seen: [] as string[], build: 'first build' } as CountingServer;
  const answer = (request: IncomingMessage, response: ServerResponse) => {
    const path = request.url!;
    const send = (type: string, body: string | Buffer, headers: Record<string, string> = {}, status = 200) => {
      response.writeHead(status, { 'Content-Type': type, ...headers });
      response.end(body);
    };
    if (path === '/sw.js') return send('text/javascript', WORKER);
    if (path === '/favicon.ico') return send('text/plain', '', {}, 404);
    state.seen.push(path);
    if (path.endsWith('.zip')) return send('application/zip', ZIP, { 'Content-Disposition': 'attachment; filename="export.zip"' });
    if (path.endsWith('.png')) return send('image/png', PIXEL);
    if (path === '/api/part') return send('text/plain', 'part', { 'Content-Range': 'bytes 0-3/10' }, 206);
    if (path === '/api/missing') return send('text/html', '<p>missing</p>', {}, 404);
    if (path === '/api/slow') {
      response.writeHead(200, { 'Content-Type': 'text/html' });
      response.write(`<p id="start">start</p>${' '.repeat(4096)}`);
      slow = response;
      return;
    }
    if (/^\/(api|chat|ws)/.test(path)) return send('text/html', '<p>document</p>', { 'X-Kept': 'yes', 'Content-Security-Policy': 'sandbox allow-same-origin' });
    send('text/html', `<div id="root">${state.build}</div>`);
  };
  let server: Server;
  const listen = (port: number) => new Promise<void>((ready) => { server = createServer(answer); server.listen(port, '127.0.0.1', ready); });
  await listen(0);
  const { port } = server!.address() as AddressInfo;
  state.origin = `http://localhost:${port}`;
  state.finishSlow = () => { slow!.end('<p id="end">end</p>'); };
  state.stop = () => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  state.restart = () => listen(port);
  return state;
}

let server: CountingServer;
test.beforeEach(async () => { server = await startServer(); });
test.afterEach(async () => { await server.stop().catch(() => {}); });

async function openControlled(page: Page): Promise<void> {
  await page.goto(server.origin);
  await page.evaluate(async () => { await navigator.serviceWorker.register('/sw.js'); await navigator.serviceWorker.ready; });
  await page.reload();
  await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated');
  expect(await page.evaluate(async () => (await (await navigator.serviceWorker.ready).navigationPreload.getState()).enabled)).toBe(true);
}

/** The requests the server got for one address opened in a new tab, settled. */
async function requestsFor(context: BrowserContext, path: string): Promise<string[]> {
  server.seen.length = 0;
  const tab = await context.newPage();
  // A download ends the navigation with an error of its own.
  await tab.goto(server.origin + path).catch((error) => { if (!path.endsWith('.zip')) throw error; });
  // Long enough for a second request to show up: it leaves as soon as the worker declines.
  await tab.waitForTimeout(700);
  await tab.close();
  return [...server.seen];
}

test('every address opened in a tab reaches the server once', async ({ context, page }) => {
  await openControlled(page);
  const counted: Record<string, number> = {};
  const paths = ['/tab/panel/board', '/api/media/document.html', '/api/media/photo.png', '/api/files/export.zip', '/api/part', '/api/missing', '/chat/x', '/ws/x'];
  for (const path of paths) counted[path] = (await requestsFor(context, path)).length;
  expect(counted).toEqual(Object.fromEntries(paths.map((path) => [path, 1])));
});

test('what the server answers under /api/ arrives as it is and is never cached', async ({ context, page }) => {
  await openControlled(page);
  const tab = await context.newPage();
  const document = await tab.goto(`${server.origin}/api/media/document.html`);
  expect(document!.status()).toBe(200);
  expect(document!.headers()).toMatchObject({ 'x-kept': 'yes', 'content-security-policy': 'sandbox allow-same-origin' });
  expect((await tab.goto(`${server.origin}/api/missing`))!.status()).toBe(404);
  expect((await tab.goto(`${server.origin}/api/part`))!.status()).toBe(206);

  const arriving = tab.waitForEvent('download');
  await tab.goto(`${server.origin}/api/files/export.zip`).catch(() => {});
  const download = await arriving;
  expect(download.suggestedFilename()).toBe('export.zip');
  expect(readFileSync(await download.path()).equals(ZIP)).toBe(true);

  // A long answer is shown while it is still being written.
  await tab.goto(`${server.origin}/api/slow`, { waitUntil: 'commit' });
  await expect(tab.locator('#start')).toBeVisible();
  await expect(tab.locator('#end')).toHaveCount(0);
  server.finishSlow();
  await expect(tab.locator('#end')).toBeVisible();

  const cached = await page.evaluate(async () => {
    const all = await Promise.all((await caches.keys()).map(async (name) => (await caches.open(name)).keys()));
    return all.flat().map((request) => new URL(request.url).pathname);
  });
  expect(cached).toEqual(['/']);
});

test('a server that restarts serves the new page, one that stays down the offline copy', async ({ page }) => {
  // Two navigations wait out the worker's retries, about 7 s for the second.
  test.slow();
  await openControlled(page);
  await server.stop();
  server.build = 'second build';
  const back = page.waitForTimeout(600).then(() => server.restart());
  await page.goto(`${server.origin}/tab/panel/board`);
  await back;
  await expect(page.locator('#root')).toHaveText('second build');
  await server.stop();
  await page.goto(`${server.origin}/task/any`);
  await expect(page.locator('#root')).toHaveText('second build');
});
