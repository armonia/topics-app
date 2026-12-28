/**
 * WHAT A NATIVE PANE SHOWS UNTIL ITS FIRST PAGE.
 *
 * The desktop view is born see-through, so until a page arrives the person sees
 * what the pane draws under it: the app's ground and the address being opened.
 * The shell is faked and its page stays on the way for as long as the test wants.
 * Screens for the design-system gate go to test-results/visual-proof.
 */
import { expect, test, type Page } from "@playwright/test";
import { goToApp } from "./helpers";
import { seedPaneStore } from "./helpers/api-fixtures";
import { fakeTauriShell } from "./helpers/fake-tauri-shell";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

const URL_OPENED = "https://example.com/slow";

/** A shell whose page is loading until `window.__arrived` is set. */
async function fakeSlowShell(page: Page): Promise<void> {
  await fakeTauriShell(page, ({ url }) => {
    const w = window as unknown as { __arrived?: boolean };
    return (cmd: string) => {
      if (cmd === "browser_take_nav_state") {
        return Promise.resolve([{ url, title: "", loading: !w.__arrived, canGoBack: false, canGoForward: false }]);
      }
      if (cmd === "browser_eval_js") return Promise.resolve("");
      if (cmd.startsWith("browser_take_") || cmd === "browser_download_progress") return Promise.resolve([]);
      return Promise.resolve(null);
    };
  }, { url: URL_OPENED });
}

for (const width of [375, 768, 1440, 3440]) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`names the address on the app's ground until the page comes: ${width} ${colorScheme}`, async ({ page, request }) => {
      test.info().annotations.push({ type: "spec", description: "BROWSER-GROUND-01" });
      await page.setViewportSize({ width, height: { 375: 812, 3440: 1440 }[width] ?? 900 });
      await page.emulateMedia({ colorScheme });
      const paneId = "browser:first-page-probe";
      await seedPaneStore(request, () => ({
        panes: { [paneId]: { id: paneId, type: "browser", title: "example.com", url: URL_OPENED } },
        groups: { "group:default": { id: "group:default", paneIds: [paneId], splitRatio: 1, splitAxis: "horizontal" } },
        projects: {},
        groupOrder: ["group:default"],
        closedStack: [],
      }));
      await fakeSlowShell(page);
      await goToApp(page);

      // On a phone the app opens on the list: the pane is one tap away.
      if (width < 768) {
        await page.locator('[aria-label="Topics sidebar"]').getByText("example.com", { exact: true }).first().click();
      }
      const cell = page.getByTestId("browser-native-placeholder");
      await expect(cell).toBeInViewport({ ratio: 0.9, timeout: 30_000 });
      const waiting = cell.getByTestId("browser-page-opening");
      await expect(waiting).toBeVisible({ timeout: 10_000 });
      await expect(waiting).toContainText("example.com");

      // The ground covers the whole cell, in the color of the app.
      const [ground, pane] = [await waiting.boundingBox(), await cell.boundingBox()];
      expect(ground).toEqual(pane);
      const colors = await waiting.evaluate((el) => {
        const probe = document.createElement("div");
        probe.className = "bg-app-bg";
        document.body.append(probe);
        const app = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return { app, ground: getComputedStyle(el).backgroundColor };
      });
      expect(colors.ground).toBe(colors.app);
      await page.screenshot({ path: `test-results/visual-proof/native-first-page-${width}-${colorScheme}.png` });

      // The page comes: nothing is left under the view to show through it.
      await page.evaluate(() => { (window as unknown as { __arrived: boolean }).__arrived = true; });
      await expect(waiting).toHaveCount(0, { timeout: 10_000 });
      await expect(cell.getByTestId("browser-native-ground")).toHaveCount(0);
    });
  }
}
