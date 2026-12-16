import { test, expect } from "./fixtures/browser-v2.fixture";
import { goToApp } from "./helpers";
import { closeAllBrowserContexts, createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

/**
 * THE CHAT'S FLOATING BROWSER WINDOW SHOWS ITS PAGE, AND STILL COVERS A BROWSER PANE.
 *
 * Two frame layers: the page of a pane sits on the low one, the page of the
 * floating window on one above the window. A single high layer would paint the
 * pane's page over the window and its resize handles; a single low one hides
 * the window's own page behind the window. The window is opened over a browser
 * pane in the split, then the screen is asked who answers:
 *  - the window's title bar (over the pane's page) answers itself, not a frame;
 *  - the window's page answers a real mouse click, no keyboard.
 *
 * @covers CHAT-BROWSER-05
 */
const WIN_URL = "https://window-page.test/";
const PANE_URL = "https://pane-page.test/";
const PAGE = (label: string): string =>
  `<!doctype html><body style="margin:0"><button id="go" style="width:100vw;height:100vh;font-size:32px" onclick="document.body.dataset.clicked='1'">${label}</button>`;

test.describe("floating browser window over a browser pane", () => {
  test.use({ viewport: { width: 1100, height: 760 } });
  let topicId = "";
  let topicName = "";
  const ctx = `winpane-${Date.now()}`;

  test.beforeAll(async ({ request }) => {
    topicName = `win-over-pane-${Date.now()}`;
    topicId = (await createTopic(request, topicName)).id;
  });
  test.afterAll(async ({ request }) => {
    await closeAllBrowserContexts(request).catch(() => {});
    if (topicId) await deleteTopic(request, topicId).catch(() => {});
  });

  test("the window's bar beats the pane's page, and a real click reaches the window's page", async ({ page, browserProcessPageV2, request }) => {
    await resetPaneStore(request, [topicId]);
    const res = await request.put(`${E2E_BASE}/api/ui-state/topic-browser:${topicId}`, {
      ignoreHTTPSErrors: true,
      data: {
        mode: "exp", minPos: { right: 24, bottom: 24 }, expandedWidth: null,
        tabs: [{ contextId: ctx, url: WIN_URL, title: "Window", openedBy: "agent" }],
        activeContextId: ctx, promoted: [],
      },
    });
    expect(res.ok()).toBeTruthy();

    await browserProcessPageV2.mockBrowserWs({ framesPerSecond: 15 });
    await browserProcessPageV2.mockBrowserContexts([]);
    await browserProcessPageV2.mockRemoteBrowserPane({ connected: true, url: WIN_URL, title: "Window", hasScreenshot: true });
    await page.route(/\/api\/browsers\/[^/]+$/, (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const id = new URL(route.request().url()).pathname.split("/").pop();
      if (id === "framable") return route.fallback();
      const url = id === ctx ? WIN_URL : PANE_URL;
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ url, title: "Page", connected: true }) });
    });
    await page.route(/\/api\/browsers\/framable/, (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ framable: true }) }));
    await page.route(`${WIN_URL}**`, (route) => route.fulfill({ status: 200, contentType: "text/html", body: PAGE("window page") }));
    await page.route(`${PANE_URL}**`, (route) => route.fulfill({ status: 200, contentType: "text/html", body: PAGE("pane page") }));

    await goToApp(page);
    await page.keyboard.press("Escape");

    // A browser pane first (a browser opened inside a chat goes to the chat's
    // window, so the pane is made before the chat), then the chat beside it on
    // the LEFT: the window floats at the bottom right, over the pane.
    await page.getByTestId("pane-add-menu-trigger").first().click();
    await page.getByTestId("pane-add-menu-browser").click();
    // The stubbed context already reports its page, so no address is typed:
    // the pane loads it by itself.
    await expect(page.locator(`[data-browser-frame-for]:not([data-browser-frame-for="${ctx}"]) iframe`)).toBeAttached({ timeout: 15_000 });

    const row = page.locator(`[role="treeitem"][aria-label="${topicName}"]`).first();
    await row.click({ button: "right" });
    await page.getByRole("menuitem", { name: /^(Disposizione|Layout)$/ }).click();
    await page.getByRole("menuitem", { name: /sinistra|left/i }).click();

    const win = page.locator('[data-testid="topic-browser-window"]');
    await expect(win).toBeVisible({ timeout: 15_000 });
    const winFrame = page.locator(`[data-browser-frame-for="${ctx}"] iframe`);
    await expect(winFrame).toBeAttached({ timeout: 15_000 });
    await expect(page.locator('[data-browser-frame-for]:not([data-browser-frame-for="' + ctx + '"]) iframe')).toBeAttached({ timeout: 15_000 });

    // The window sits over the pane: its bar is where the pane's page is.
    const bar = win.locator("> div").first();
    const paneFrame = page.locator(`[data-browser-frame-for]:not([data-browser-frame-for="${ctx}"]) iframe`).first();
    const center = (b: { x: number; y: number; width: number; height: number }) => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
    const inside = (pt: { x: number; y: number }, b: { x: number; y: number; width: number; height: number }) =>
      pt.x >= b.x && pt.x <= b.x + b.width && pt.y >= b.y && pt.y <= b.y + b.height;
    let barBox = (await bar.boundingBox())!;
    const paneBox = (await paneFrame.boundingBox())!;
    if (!inside(center(barBox), paneBox)) {
      // Drag the window by its bar so that the bar lands over the pane.
      const from = center(barBox);
      const to = center(paneBox);
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(to.x, to.y, { steps: 10 });
      await page.mouse.up();
      barBox = (await bar.boundingBox())!;
    }
    expect(inside(center(barBox), (await paneFrame.boundingBox())!), "the window's bar lies over the pane's page").toBe(true);
    const hit = await page.evaluate(({ x, y }) => {
      const el = document.elementFromPoint(x, y);
      return { inWindow: !!el?.closest('[data-testid="topic-browser-window"]'), tag: el?.tagName ?? "" };
    }, { x: barBox.x + barBox.width / 2, y: barBox.y + barBox.height / 2 });
    expect(hit, "the window's bar answers, not the pane's page").toEqual({ inWindow: true, tag: expect.not.stringMatching(/IFRAME/) });

    // A real click on the bar over the pane must not reach the pane's page.
    const barPoint = center(barBox);
    await page.mouse.click(barPoint.x, barPoint.y);
    await expect(
      page.frameLocator('[data-browser-frame-for]:not([data-browser-frame-for="' + ctx + '"]) iframe').first().locator('body[data-clicked="1"]'),
    ).toHaveCount(0);

    // A real mouse click in the window's page, no keyboard.
    await page.screenshot({ path: "test-results/visual-proof/browser-window-page-visible.png" });
    await page.frameLocator(`[data-browser-frame-for="${ctx}"] iframe`).locator("#go").click({ timeout: 15_000 });
    await expect(
      page.frameLocator(`[data-browser-frame-for="${ctx}"] iframe`).locator('body[data-clicked="1"]'),
    ).toBeAttached({ timeout: 10_000 });
  });
});
