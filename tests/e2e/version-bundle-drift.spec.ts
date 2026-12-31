import { test, expect } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { isEvidenceRun } from "./helpers/evidence";
import { reachVersion } from "./helpers/open-version-page";

hermetic(test);

/**
 * STATUSLINE-03 - the version admits when the CODE on screen is not the one it
 * is showing.
 *
 * The menu's row says the number alone, in the colour of a warning; the page it
 * opens says it in words.
 *
 * The row reads `/api/version`, which the server re-reads off `package.json`
 * fresh, so a bump is never stale. `public/` is a different story: it is a
 * deploy artefact rebuilt by hand (docs/build-watch-decision.md), so it can sit
 * days behind. On 2026-08-29 it sat four versions behind and the number happily
 * showed the repo number over old code.
 *
 * Hermetic: `/api/version` is stubbed, so the drift is produced without
 * touching the tree. The bundle's own baked `__APP_VERSION__` is whatever this
 * build carries, and `9.9.9` is guaranteed not to be it.
 */
test.describe("The version vs the bundle on screen", () => {
  test("STATUSLINE-03: a repo version different from the bundle is declared", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "STATUSLINE-03" });

    // `/api/…` is passed straight through by the service worker, so page.route
    // sees it (the reasoning is spelled out in changelog.spec.ts).
    await page.route("**/api/version", (r) =>
      r.fulfill({ json: { version: "9.9.9" }, headers: { "Cache-Control": "no-store" } }),
    );
    await page.goto("/");

    const tail = await reachVersion(page);
    await expect(tail).toContainText("9.9.9");
    // The colour of the number: alone it cannot say that it disagrees with the
    // code underneath it.
    await expect(tail).toHaveClass(/amber/);
    await tail.click();
    const block = page.getByTestId("settings-version-drift");
    await expect(block).toBeVisible();
    // Both numbers, or the sentence is an alarm without a fact.
    await expect(block).toContainText("9.9.9");
    await expect(block).toContainText("build:client");

    // Delivery evidence: the whole point is a sentence that has to be READ, and
    // a full 1280px frame shrunk to a card is a grey smudge. Crop to the corner
    // that carries it, in a landscape box (the card crops a tall image at the
    // bottom). No-op in a normal run.
    if (isEvidenceRun()) {
      const box = await block.boundingBox();
      if (box) {
        const W = 320;
        const H = 210;
        await page.screenshot({
          path: "test-results/bundle-drift-evidence.png",
          clip: {
            x: Math.min(Math.max(0, box.x - 22), 1280 - W),
            y: Math.min(Math.max(0, box.y - 22), 800 - H),
            width: W,
            height: H,
          },
        });
      }
    }
  });

  test("STATUSLINE-03b: with no repo version to compare, nothing is declared", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "STATUSLINE-03b" });

    // The server is unreachable for this fact: a standalone bundle, or a server
    // that could not read a version. A missing fact is not a drift.
    await page.route("**/api/version", (r) => r.abort());
    await page.goto("/");

    const tail = await reachVersion(page);
    await expect(tail).not.toHaveClass(/amber/);
    await tail.click();
    // The page is on screen first: an absent sentence on a page not drawn proves nothing.
    await expect(page.getByTestId("settings-version")).toBeVisible();
    await expect(page.getByTestId("settings-version-drift")).toHaveCount(0);
  });
});
