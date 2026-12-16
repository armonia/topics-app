import { test, expect } from "@playwright/test";
import { tabFor, closeTabViaX } from "./helpers/multi-client";
import { resetPaneStore } from "./helpers/api-fixtures";
import { goToApp } from "./helpers";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

/**
 * PANE-STORE-CRASH-01: a tab closed while the server is unreachable stays
 * closed after the renderer crashes. The close lives only in localStorage (the
 * PUT retries gave up), so the next boot must notice it was never delivered
 * and push it, instead of hydrating the server's older copy with the tab back.
 */
test.describe("pane-store-v2 close survives a WebContent crash", () => {
  test("PANE-STORE-CRASH-01: close with server down 30 s, crash, reopen: tab stays closed", async ({ browser }) => {
    test.setTimeout(120_000);
    test.info().annotations.push({ type: "spec", description: "PANE-STORE-CRASH-01" });
    const stamp = Date.now();
    const closePane = `browser:e2e-crash-close-${stamp}`;
    const keepPane = `browser:e2e-crash-keep-${stamp}`;

    const ctx = await browser.newContext({ baseURL: E2E_BASE });
    try {
      await resetPaneStore(ctx.request, [keepPane, closePane]);
      let page = await ctx.newPage();
      await page.routeWebSocket(/\/ws\/browser\//, () => { /* no real browser engine */ });
      await goToApp(page);
      await expect(tabFor(page, closePane).first()).toBeVisible({ timeout: 10000 });

      // Server away for writes: every pane-store PUT dies at the network.
      const down = (route: { abort: () => Promise<void> }) => route.abort();
      await ctx.route(/pane-store-v2/, async (route) => {
        if (route.request().method() === "PUT") return down(route);
        return route.continue();
      });

      await closeTabViaX(page, closePane);
      await expect(tabFor(page, closePane)).toHaveCount(0, { timeout: 10000 });

      // Hold the outage for 30 s, past every retry the page makes.
      await page.waitForFunction((from) => Date.now() - from >= 30_000, Date.now(), { polling: 1000, timeout: 45_000 });

      // The WebContent dies: in-memory retry state is gone, localStorage stays.
      const cdp = await ctx.newCDPSession(page);
      await cdp.send("Page.crash").catch(() => { /* the session dies with the page */ });
      await page.waitForEvent("crash", { timeout: 10000 }).catch(() => { /* already seen */ });
      await page.close().catch(() => { /* best-effort */ });

      // Server back; reopen in the same profile.
      await ctx.unroute(/pane-store-v2/);
      page = await ctx.newPage();
      await page.routeWebSocket(/\/ws\/browser\//, () => { /* no real browser engine */ });
      await goToApp(page);
      await expect(tabFor(page, keepPane).first()).toBeVisible({ timeout: 10000 });
      await expect(tabFor(page, closePane)).toHaveCount(0);
    } finally {
      await ctx.close().catch(() => { /* best-effort */ });
    }
  });
});
