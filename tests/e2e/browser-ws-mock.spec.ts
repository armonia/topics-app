/**
 * The mock of the browser's socket goes quiet with its socket and with its page.
 * Its frames used to outlive both: every test left a few timers behind in the
 * worker, and after some twenty tests the runner spent its whole core on them
 * and a single `fill` took a minute, which read as an app that froze.
 *
 * @covers E2E-GATE-04
 */
import { expect, type Page } from "@playwright/test";
import { BrowserProcessPageV2, test } from "./fixtures/browser-v2.fixture";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

const HOST = "http://mock.test/";

async function openSocket(page: Page): Promise<BrowserProcessPageV2> {
  const mock = new BrowserProcessPageV2(page);
  await mock.mockBrowserWs();
  await page.route(HOST, (route) => route.fulfill({ contentType: "text/html", body: "<p>empty</p>" }));
  await page.goto(HOST);
  await page.evaluate(() => { (window as unknown as { s: WebSocket }).s = new WebSocket("ws://mock.test/ws/browser/one"); });
  await expect.poll(() => mock.framesPushed).toBeGreaterThan(3);
  return mock;
}

/** Fifteen frames a second: half a second of silence is seven that did not leave. */
async function expectQuiet(mock: BrowserProcessPageV2): Promise<void> {
  await expect.poll(async () => {
    const before = mock.framesPushed;
    await new Promise((done) => setTimeout(done, 500));
    return mock.framesPushed - before;
  }, { timeout: 3_000 }).toBe(0);
}

test("the page closes its socket: no more frames, and the page is told", async ({ page }) => {
  const mock = await openSocket(page);
  await page.evaluate(() => new Promise<void>((done) => {
    const { s } = window as unknown as { s: WebSocket };
    s.onclose = () => done();
    s.close();
  }));
  await expectQuiet(mock);
});

test("the server side drops it: no more frames", async ({ page }) => {
  const mock = await openSocket(page);
  mock.closeWs();
  await expectQuiet(mock);
});

test("the page goes: no more frames", async ({ context }) => {
  const page = await context.newPage();
  const mock = await openSocket(page);
  await page.close();
  await expectQuiet(mock);
});
