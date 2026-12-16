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
    const serverPaneIds = async (): Promise<string[]> => {
      const res = await ctx.request.get("/api/ui-state/pane-store-v2");
      const body = (await res.json()) as { value?: { panes?: Record<string, unknown> } };
      return Object.keys(body.value?.panes ?? {});
    };
    try {
      await resetPaneStore(ctx.request, [keepPane, closePane]);
      const seeded = await serverPaneIds();
      let page = await ctx.newPage();
      const lost: string[] = [];
      // The close also travels to the server as a /ws frame (close-marker): with
      // the server away nothing the page sends reaches it, while it can still
      // hear the server.
      await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
        const server = ws.connectToServer();
        server.onMessage((message) => ws.send(message));
        ws.onMessage((frame) => { lost.push(String(frame).slice(0, 80)); });
      });
      // A pagehide beacon bypasses request routing and would deliver the close
      // as the page dies; with the server away it must fail like any other write.
      await page.addInitScript(() => {
        navigator.sendBeacon = () => false;
      });
      await page.routeWebSocket(/\/ws\/browser\//, () => { /* no real browser engine */ });
      await goToApp(page);
      await expect(tabFor(page, closePane).first()).toBeVisible({ timeout: 10000 });

      const loaded = await serverPaneIds();
      // Server away for writes: every write dies at the network.
      const down = (route: { abort: () => Promise<void> }) => route.abort();
      // Every write dies, not only the pane-store PUT: a browser close also
      // travels as a tombstone write and a context DELETE that would otherwise
      // let the server drop the pane without ever seeing the pane-store push.
      const blocked: string[] = [];
      await ctx.route(/\/api\//, async (route) => {
        if (route.request().method() !== "GET") {
          blocked.push(`${route.request().method()} ${route.request().url()}`);
          return down(route);
        }
        return route.continue();
      });

      await closeTabViaX(page, closePane);
      await expect(tabFor(page, closePane)).toHaveCount(0, { timeout: 10000 });

      // Hold the outage for 30 s, past every retry the page makes.
      await page.waitForFunction((from) => Date.now() - from >= 30_000, Date.now(), { polling: 1000, timeout: 45_000 });

      // The WebContent dies: the page goes without running unload handlers, so
      // in-memory retry state is gone and only localStorage stays. (A real
      // Page.crash takes the whole headless browser down with it on CI.)
      await page.close({ runBeforeUnload: false });

      // Cause check: the server never heard about the close.
      const heldByServer = await serverPaneIds();
      expect(heldByServer, `seeded=${seeded.length} loaded=${loaded.length} lostFrames=${lost.filter((f) => !f.includes("ping")).join(" ; ")} blocked writes: ${blocked.join(" | ")}`).toContain(closePane);

      // Server back; reopen in the same profile.
      await ctx.unroute(/\/api\//);
      page = await ctx.newPage();
      await page.routeWebSocket(/\/ws\/browser\//, () => { /* no real browser engine */ });
      await goToApp(page);
      await expect(tabFor(page, keepPane).first()).toBeVisible({ timeout: 10000 });
      await expect(tabFor(page, closePane)).toHaveCount(0);
      // The real cause: the reboot delivered the close, so the SERVER copy no
      // longer holds the pane (hiding it locally is not enough).
      await expect.poll(serverPaneIds, { timeout: 15000 }).not.toContain(closePane);
      expect(await serverPaneIds()).toContain(keepPane);
    } finally {
      await ctx.close().catch(() => { /* best-effort */ });
    }
  });
});
