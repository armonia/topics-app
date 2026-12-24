// @covers OSLINK-02 SWCACHE-01
/**
 * One navigation, one request on the server, with the shipped service worker in
 * control. The worker turns navigation preload on: a navigation it does not answer
 * with that response is sent twice. Counted on a server of this spec, because the
 * preload is out of reach of `page.route` and of the page's own view of the network.
 */
import { expect, type Page, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { hermetic } from './fixtures/hermetic';
import { serviceWorkerActivated } from './helpers/service-worker';

hermetic(test);

test.use({ serviceWorkers: 'allow', acceptDownloads: true });

const WORKER = readFileSync(join(__dirname, '../../client/public/sw.js'), 'utf8');
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const ZIP = Buffer.alloc(3_000_000, 'topics');

interface CountingServer { origin: string; seen: string[]; build: string; scripted: boolean; down: boolean; refused: number; finishSlow: () => void; stop: () => Promise<void> }

async function startServer(): Promise<CountingServer> {
  let slow: ServerResponse | undefined;
  const state = { seen: [] as string[], build: 'first build', scripted: false, down: false, refused: 0 } as CountingServer;
  const answer = (request: IncomingMessage, response: ServerResponse) => {
    if (state.down) {
      state.refused += 1;
      request.socket.destroy();
      return;
    }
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
    // `no-store`: the browser has no copy of its own, so only the worker's can open the page.
    if (path === '/app.js') return send('text/javascript', `import('/lazy.js').then(({ text }) => { document.getElementById('root').textContent = text; });`, { 'Cache-Control': 'no-store' });
    if (path === '/lazy.js') return send('text/javascript', `export const text = '${state.build}';`, { 'Cache-Control': 'no-store' });
    if (state.scripted) return send('text/html', '<div id="root"></div><script src="/app.js"></script>', { 'X-Bundle-Rev': state.build });
    // The real server names the bundle of the page in this header (`appShellResponse`).
    send('text/html', `<div id="root">${state.build}</div>`, { 'X-Bundle-Rev': state.build });
  };
  const server = createServer(answer);
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  state.origin = `http://localhost:${(server.address() as AddressInfo).port}`;
  state.finishSlow = () => { slow!.end('<p id="end">end</p>'); };
  state.stop = () => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  return state;
}

let server: CountingServer;
test.beforeEach(async () => { server = await startServer(); });
test.afterEach(async () => { await server.stop(); });

/** The first visit: the page that installs the worker is not served by it. */
async function visitOnce(page: Page): Promise<void> {
  await page.goto(server.origin);
  await page.evaluate(async () => { await navigator.serviceWorker.register('/sw.js'); });
  await serviceWorkerActivated(page);
}

/** The copy is taken after the page has its answer, so the page is no sign of it. */
const offlineCopyHolds = (page: Page, build: string) =>
  expect.poll(() => page.evaluate(async () => (await caches.match('/'))?.text())).toContain(build);

async function openWithWorker(page: Page): Promise<void> {
  await visitOnce(page);
  await page.reload();
  await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated');
  expect(await page.evaluate(async () => (await (await navigator.serviceWorker.ready).navigationPreload.getState()).enabled)).toBe(true);
  // Its request would otherwise land in what the test counts next.
  await offlineCopyHolds(page, server.build);
}

test('every address opened in a tab reaches the server once', async ({ context, page }) => {
  await openWithWorker(page);
  server.seen.length = 0;
  const paths = ['/api/media/document.html', '/api/media/photo.png', '/api/files/export.zip', '/api/part', '/api/missing', '/chat/x', '/ws/x', '/tab/panel/board'];
  for (const path of paths) {
    const tab = await context.newPage();
    // A download ends the navigation with an error of its own. No wait is needed after
    // it: of two requests, the second is the one that fills the tab.
    await tab.goto(server.origin + path).catch((error) => { if (!path.endsWith('.zip')) throw error; });
    await tab.close();
  }
  expect(server.seen).toEqual(paths);
});

test('what the server answers under /api/ arrives as it is and is never cached', async ({ context, page }) => {
  await openWithWorker(page);
  const tab = await context.newPage();
  const document = await tab.goto(`${server.origin}/api/media/document.html`);
  expect(document!.status()).toBe(200);
  expect(document!.headers()).toMatchObject({ 'x-kept': 'yes', 'content-security-policy': 'sandbox allow-same-origin' });
  expect((await tab.goto(`${server.origin}/api/missing`))!.status()).toBe(404);
  expect((await tab.goto(`${server.origin}/api/part`))!.status()).toBe(206);

  const nextDownload = tab.waitForEvent('download');
  await tab.goto(`${server.origin}/api/files/export.zip`).catch(() => {});
  const download = await nextDownload;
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
  await openWithWorker(page);
  server.down = true;
  server.build = 'second build';
  const navigation = page.goto(`${server.origin}/tab/panel/board`);
  await expect.poll(() => server.refused).toBeGreaterThan(0);
  server.down = false;
  await navigation;
  await expect(page.locator('#root')).toHaveText('second build');
  await offlineCopyHolds(page, 'second build');
  server.down = true;
  await page.goto(`${server.origin}/task/any`);
  await expect(page.locator('#root')).toHaveText('second build');
});

test('with the server down the app never opens in pieces: whole after two visits, not at all after one', async ({ context, page }) => {
  // Each navigation waits out the worker's retries, about 7 s.
  test.slow();
  server.scripted = true;
  await visitOnce(page);
  await expect(page.locator('#root')).toHaveText('first build');
  server.down = true;
  // In a tab of its own: Chromium loads its error page after the failure, and that
  // would interrupt the next navigation of the same tab.
  const tab = await context.newPage();
  await expect(tab.goto(`${server.origin}/task/any`)).rejects.toThrow();
  await tab.close();

  server.down = false;
  await page.goto(server.origin);
  await expect(page.locator('#root')).toHaveText('first build');
  await expect.poll(() => page.evaluate(async () => Promise.all(['/', '/app.js', '/lazy.js'].map(async (path) => Boolean(await caches.match(path)))))).toEqual([true, true, true]);
  server.down = true;
  await page.goto(`${server.origin}/task/any`);
  await expect(page.locator('#root')).toHaveText('first build');
});

test('a new build renews the offline copy, with one request of its own', async ({ page }) => {
  await openWithWorker(page);
  server.build = 'second build';
  server.seen.length = 0;
  await page.goto(`${server.origin}/tab/panel/board`);
  await expect(page.locator('#root')).toHaveText('second build');
  await offlineCopyHolds(page, 'second build');
  await page.goto(`${server.origin}/task/any`);
  // The copy is a request for `/`: each address opened still arrives once.
  expect(server.seen).toEqual(['/tab/panel/board', '/', '/task/any']);
});
