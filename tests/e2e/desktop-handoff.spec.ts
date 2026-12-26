// @covers OSLINK-02
/**
 * A permalink opened from outside in a Mac browser. The server's answer is
 * stubbed (CI has no desktop app); what is real is the page: what it asks,
 * and what it shows for each of the two answers.
 */
import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fakeTauriShell } from './helpers/fake-tauri-shell';
import { hermetic } from './fixtures/hermetic';
import { resetPaneStore } from './helpers/api-fixtures';
import { serviceWorkerActivated } from './helpers/service-worker';
import { E2E_BASE } from './helpers/test-server';
import { OPEN_IN_APP_PATH } from '../../shared/desktop-handoff';

hermetic(test);

test.use({
  userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36',
});

const TAB_LINK = '/tab/panel/board';
const ENDPOINT = '**/api/tabs/open-in-app';
const SIDEBAR = '[aria-label="Topics sidebar"]';

/**
 * What another program does: a NEW tab whose first page is the link. `page.goto`
 * is not that, it navigates a tab that already holds about:blank in its history.
 */
async function openFromOutside(context: BrowserContext, blank: Page, baseURL: string | undefined): Promise<Page> {
  const opened = context.waitForEvent('page');
  await blank.evaluate((url) => { window.open(url, '_blank', 'noopener'); }, new URL(TAB_LINK, baseURL).href);
  return opened;
}

test('app running: the link goes to the app and the app shell never loads here', async ({ context, page, baseURL }) => {
  const asked: unknown[] = [];
  await context.route(ENDPOINT, (route) => {
    asked.push(route.request().postDataJSON());
    return route.fulfill({ json: { opened: true } });
  });
  // Keep the tab alive to look at it: in real use it closes itself.
  await context.addInitScript(() => { window.close = () => { (window as unknown as { closed_: boolean }).closed_ = true; }; });
  const tab = await openFromOutside(context, page, baseURL);
  await expect(tab.getByTestId('desktop-handoff')).toBeVisible();
  await expect(tab.locator(SIDEBAR)).toHaveCount(0);
  expect(asked).toEqual([{ path: TAB_LINK }]);
  expect(await tab.evaluate(() => (window as unknown as { closed_?: boolean }).closed_)).toBe(true);
  // The design-system gate (D20) asks for the screen at the four widths. PNG: the
  // artifact of a pull request (`e2e-screens`) carries no other image format.
  for (const width of [375, 768, 1440, 3440]) {
    await tab.setViewportSize({ width, height: 900 });
    await tab.screenshot({ path: `test-results/visual-proof/desktop-handoff-${width}.png` });
  }
});

test('app closed: the same page opens in the browser, and a reload does not ask again', async ({ context, page, baseURL }) => {
  let asked = 0;
  context.on('request', (request) => { if (request.url().endsWith('/api/tabs/open-in-app')) asked += 1; });
  // Not stubbed: the real server, with no desktop app connected to it.
  const answer = context.waitForEvent('response', (response) => response.url().endsWith('/api/tabs/open-in-app'));
  const tab = await openFromOutside(context, page, baseURL);
  expect(await (await answer).json()).toEqual({ opened: false });
  await expect(tab.locator(SIDEBAR)).toBeVisible({ timeout: 15_000 });
  await expect(tab.getByTestId('desktop-handoff')).toHaveCount(0);
  await tab.reload();
  await expect(tab.locator(SIDEBAR)).toBeVisible({ timeout: 15_000 });
  expect(asked).toBe(1);
});

test('a tab with a past never asks: the person is already using the browser', async ({ context, page }) => {
  let asked = 0;
  await context.route(ENDPOINT, (route) => { asked += 1; return route.fulfill({ json: { opened: true } }); });
  await page.goto(TAB_LINK);
  await expect(page.locator(SIDEBAR)).toBeVisible({ timeout: 15_000 });
  expect(asked).toBe(0);
});

/** Counts what the page asks, and answers as a running app would. */
async function runningApp(context: BrowserContext): Promise<{ asked: number }> {
  const seen = { asked: 0 };
  await context.route(ENDPOINT, (route) => { seen.asked += 1; return route.fulfill({ json: { opened: true } }); });
  return seen;
}

/**
 * A new tab on a page of another origin that hides the link in a frame, no click.
 * A real server: a page made up by `route.fulfill` has no address space, and
 * Chromium would refuse its frame by itself, proving nothing about ours.
 */
async function openStranger(context: BrowserContext, blank: Page, baseURL: string | undefined): Promise<Page> {
  const link = new URL(TAB_LINK, baseURL).href;
  const stranger = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.end(`<iframe src="${link}" style="width:1200px;height:700px;opacity:0"></iframe>`);
  });
  await new Promise<void>((ready) => stranger.listen(0, '127.0.0.1', ready));
  context.on('close', () => stranger.close());
  const opened = context.waitForEvent('page');
  await blank.evaluate((url) => { window.open(url, '_blank', 'noopener'); }, `http://127.0.0.1:${(stranger.address() as AddressInfo).port}/`);
  const tab = await opened;
  // The page's `load` waits for its frame's, once the new tab has left about:blank.
  await tab.waitForURL(/127\.0\.0\.1/, { waitUntil: 'load' });
  return tab;
}

test('a foreign page that frames the link gets no app and no frame', async ({ context, page, baseURL }) => {
  const app = await runningApp(context);
  const tab = await openStranger(context, page, baseURL);
  // The server refuses the frame, so the app never runs inside it.
  await expect(tab.frameLocator('iframe').locator('#root')).toHaveCount(0);
  expect(app.asked).toBe(0);
});

test('a framed page never asks, even from a server that allows the frame', async ({ context, page, baseURL }) => {
  const app = await runningApp(context);
  // Strip the server's refusal, to read the page's own guard by itself.
  await context.route(new URL(TAB_LINK, baseURL).href, async (route) => {
    const response = await route.fetch();
    const headers = response.headers();
    delete headers['content-security-policy'];
    await route.fulfill({ response, headers });
  });
  const tab = await openStranger(context, page, baseURL);
  // The app booting inside the frame means the bundle ran and took its decision.
  await expect(tab.frameLocator('iframe').locator(SIDEBAR)).toBeAttached({ timeout: 15_000 });
  expect(app.asked).toBe(0);
});

test('a `noreferrer` link opened from inside Topics stays in the browser', async ({ context, page }) => {
  const app = await runningApp(context);
  // A same-origin page stands for Topics; the link has the attributes the chat gives its own.
  await page.goto('/manifest.json');
  const opened = context.waitForEvent('page');
  await page.evaluate((href) => {
    const a = Object.assign(document.createElement('a'), { href, target: '_blank', rel: 'noreferrer', textContent: 'card' });
    document.body.append(a);
    a.click();
  }, TAB_LINK);
  const tab = await opened;
  await expect(tab.locator(SIDEBAR)).toBeVisible({ timeout: 15_000 });
  expect(await tab.evaluate(() => document.referrer)).toBe('');
  expect(app.asked).toBe(0);
});

test('a link shown in the app browser pane loads there', async ({ context, page, baseURL }) => {
  const app = await runningApp(context);
  // The mark the shell injects into every page of its browser pane.
  await context.addInitScript(() => { (window as unknown as { __topicsConsoleInstalled: boolean }).__topicsConsoleInstalled = true; });
  const pane = await openFromOutside(context, page, baseURL);
  await expect(pane.locator(SIDEBAR)).toBeVisible({ timeout: 15_000 });
  await expect(pane.getByTestId('desktop-handoff')).toHaveCount(0);
  expect(app.asked).toBe(0);
});

test.describe('from the second visit on, with the service worker in control', () => {
  // The bench blocks workers by default; this is the state of every real browser.
  test.use({ serviceWorkers: 'allow' });

  test('a link from outside goes to the app, one from inside Topics does not', async ({ context, page, baseURL }) => {
    // The worker answers the page's own fetch out of reach of `context.route`, so the
    // running app is stubbed inside the page, and each ask reaches the test by a binding.
    const asked: string[] = [];
    await context.exposeBinding('handoffAsked', (_source, body: string) => { asked.push(body); });
    await context.addInitScript((endpoint) => {
      const realFetch = window.fetch.bind(window);
      const stubbedFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        if (input !== endpoint) return realFetch(input, init);
        await (window as unknown as { handoffAsked: (body: unknown) => Promise<void> }).handoffAsked(init?.body);
        return Response.json({ opened: true });
      };
      window.fetch = Object.assign(stubbedFetch, window.fetch);
      window.close = () => {};
    }, OPEN_IN_APP_PATH);
    const outside = await context.newPage();

    // First visit: boot.js installs the worker, the reload hands it the page.
    await page.goto('/');
    await expect(page.locator(SIDEBAR)).toBeVisible({ timeout: 15_000 });
    await serviceWorkerActivated(page);
    await page.reload();
    await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated');

    const fromInside = context.waitForEvent('page');
    await page.evaluate((href) => {
      const a = Object.assign(document.createElement('a'), { href, target: '_blank', rel: 'noreferrer', textContent: 'card' });
      document.body.append(a);
      a.click();
    }, TAB_LINK);
    const inside = await fromInside;
    await expect(inside.locator(SIDEBAR)).toBeVisible({ timeout: 15_000 });
    expect(await inside.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
    expect(asked).toEqual([]);

    const tab = await openFromOutside(context, outside, baseURL);
    await expect(tab.getByTestId('desktop-handoff')).toBeVisible({ timeout: 15_000 });
    expect(await tab.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
    expect(asked).toEqual([JSON.stringify({ path: TAB_LINK })]);
  });
});

/** The app window, and the frame the server sends it when it hands a link over. */
async function appWindow(page: Page, address: string): Promise<(path: string) => void> {
  await fakeTauriShell(page, () => () => null);
  let socket: { send: (frame: string) => void } | undefined;
  await page.routeWebSocket(/\/ws(\?|$)/, (ws) => { ws.connectToServer(); socket = ws; });
  await page.goto(address);
  await expect.poll(() => socket !== undefined).toBe(true);
  return (path) => socket!.send(JSON.stringify({ type: 'open-tab', path }));
}

test('the app opens the link the server hands it, also when that tab is already open', async ({ page, request }) => {
  // The tests above leave the board open in the server's layout: the app would show it
  // by itself, and this test would pass or fail on which one came first.
  await resetPaneStore(request, []);
  const topics = (await (await request.get(`${E2E_BASE}/api/topics`)).json()) as { topics: Record<string, { id: string; name: string }> };
  const topic = Object.values(topics.topics).find((t) => t.name === 'Web Search Test')!;

  const handOver = await appWindow(page, '/');
  const board = page.getByTestId('kanban-board');
  await expect(page.locator(SIDEBAR)).toBeVisible({ timeout: 15_000 });
  await expect(board).toHaveCount(0);
  // Sent until it lands: the first frame may precede the resolver's subscription.
  await expect(async () => {
    handOver(TAB_LINK);
    await expect(board).toBeVisible({ timeout: 1_000 });
  }).toPass();

  // Another link takes the front, then the board's comes back to the tab it already has.
  handOver(`/topic/${topic.id}`);
  await expect(board).toBeHidden();
  handOver(TAB_LINK);
  await expect(board).toBeVisible();
});
