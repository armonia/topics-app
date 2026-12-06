import { test, expect } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { serveFixturePage, type FixturePage } from "./helpers/fixture-page-server";

hermetic(test);

/**
 * LINK-TAB-01, the sized half: a `window.open` WITH a size is a login popup,
 * and the page that asked must get a live window back, with `opener` and
 * `postMessage` working, wherever the request comes from.
 *
 * WHY THIS PAGE. Google Identity Services opens its window with exactly this
 * feature string and gives up ("Failed to open popup window ... Maybe blocked
 * by the browser?") when the result is null, closed, or has no `closed` at
 * all. Under the desktop shell a page living in a popup got null: the popup
 * had no new-window handler. The fixture covers the three places a login
 * popup is asked for: the page itself, a cross-origin frame (the GIS button
 * is one), and a page that is already a popup.
 *
 * WHAT IT PROVES AND WHAT IT DOES NOT. Here the page runs in the Playwright
 * engine: it pins the reference behaviour the shell has to match, and keeps
 * the fixture honest. The shell half (the popup answering `window.open` and
 * `close()`) is held by `tests/unit/oauth-popup-keeps-opener.test.ts` and the
 * Rust test beside `is_popup_close_url`; the end-to-end check on the native
 * pane loads this same page in it.
 */
let fixture: FixturePage;

test.beforeAll(async () => {
  fixture = await serveFixturePage("popup-opener-page.html");
});

test.afterAll(async () => {
  await fixture?.close();
});

test.describe("LINK-TAB-01 a sized window.open keeps its opener, from a popup too", () => {
  test.beforeEach(({}, testInfo) => {
    testInfo.annotations.push({ type: "spec", description: "LINK-TAB-01" });
  });

  test("a sized popup opens, and its postMessage reaches the opener", async ({ page }) => {
    await page.goto(fixture.url);
    const [popup] = await Promise.all([page.waitForEvent("popup"), page.click("#open")]);
    await expect(page.locator("#open-result")).toHaveText("opened");
    await expect(page.locator("#received")).toHaveText("received popup-ready depth 1");
    await expect(popup.locator("#has-opener")).toHaveText("opener: yes");
  });

  test("a popup opens its own sized popup, and that one reaches it", async ({ page }) => {
    await page.goto(fixture.url);
    const [first] = await Promise.all([page.waitForEvent("popup"), page.click("#open")]);
    await expect(first.locator("#role")).toHaveText("popup");
    const [second] = await Promise.all([first.waitForEvent("popup"), first.click("#open")]);
    await expect(first.locator("#open-result")).toHaveText("opened");
    await expect(first.locator("#received")).toHaveText("received popup-ready depth 2");
    await expect(second.locator("#has-opener")).toHaveText("opener: yes");
  });

  test("a cross-origin frame opens the popup and gets its message", async ({ page }) => {
    await page.goto(`${fixture.url}?frame=1`);
    const frame = page.frameLocator("#frame");
    await expect(frame.locator("#role")).toHaveText("frame");
    const [popup] = await Promise.all([page.waitForEvent("popup"), frame.locator("#open").click()]);
    await expect(frame.locator("#open-result")).toHaveText("opened");
    await expect(frame.locator("#received")).toHaveText("received popup-ready depth 1");
    await expect(popup.locator("#has-opener")).toHaveText("opener: yes");
  });

  test("window.close() in the popup closes it", async ({ page }) => {
    await page.goto(fixture.url);
    const [popup] = await Promise.all([page.waitForEvent("popup"), page.click("#open")]);
    await expect(popup.locator("#role")).toHaveText("popup");
    await Promise.all([popup.waitForEvent("close"), popup.click("#close")]);
    expect(popup.isClosed()).toBe(true);
  });
});
