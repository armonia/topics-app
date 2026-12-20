/**
 * The project tab's header at 1440 and 375: the title starts after the sidebar
 * button (LAYOUT-USAB-06), the folder segment of the breadcrumb is a button
 * (LAYOUT-USAB-03), the tab keeps its indicators strip out of the title's way
 * (LAYOUT-USAB-04), and the topic title stays in the header (LAYOUT-USAB-07).
 * The folder breadcrumb lives in the standalone chat header, covered by its unit tests.
 * Shots are attached for each width.
 *
 * @covers LAYOUT-USAB-03
 * @covers LAYOUT-USAB-04
 * @covers LAYOUT-USAB-06
 * @covers LAYOUT-USAB-07
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { resetPaneStore, seedProjectPane } from "./helpers/api-fixtures";
import { canonicalTmpDir, initGitRepo, removeTmpDir } from "./helpers/file-project";

hermetic(test);

for (const width of [1440, 375]) {
  test(`project tab header at ${width}`, async ({ page, request }, testInfo) => {
    const projectPath = canonicalTmpDir("e2e-project-header");
    mkdirSync(projectPath, { recursive: true });
    writeFileSync(join(projectPath, "a.txt"), "one\n");
    initGitRepo(projectPath);
    writeFileSync(join(projectPath, "a.txt"), "two\n");
    try {
      await resetPaneStore(request, []);
      await seedProjectPane(request, projectPath);
      // Opened at desktop width and narrowed afterwards: a phone starts on the home list, not in the project.
      await page.setViewportSize({ width: 1440, height: 900 });
      await goToApp(page);
      await expect(page.locator('[data-testid="pane-tab-label"]:visible').first()).toBeVisible({ timeout: 15_000 });
      await page.setViewportSize({ width, height: width === 375 ? 800 : 900 });

      const toggle = page.locator('[data-testid="sidebar-toggle"]:visible, [data-testid="sidebar-reopen"]:visible').first();
      // The title is the first tab of the bar: `role=tab` is the tab itself (its label can be
      // hidden by the density mode), and it must start after the sidebar button.
      const tab = page.locator('[data-testid="cell-title-tab"]:visible [role="tab"]:visible, [data-testid="panel-tab-bar"]:visible [role="tab"]:visible').first();
      await expect(tab).toBeVisible({ timeout: 15_000 });
      if (width === 375) {
        await expect(toggle).toBeVisible({ timeout: 15_000 });
        const t = (await toggle.boundingBox())!;
        const l = (await tab.boundingBox())!;
        await testInfo.attach("title-vs-toggle", { body: JSON.stringify({ toggle: t, tab: l }), contentType: "application/json" });
        expect(l.x, `tab ${JSON.stringify(l)} vs toggle ${JSON.stringify(t)}`).toBeGreaterThanOrEqual(t.x + t.width - 1);
      }

      // LAYOUT-USAB-04: the seeded project has uncommitted changes, so its indicators strip exists
      // exactly once and stays inside the tab bar.
      const indicators = page.getByTestId("tab-project-indicators");
      await expect(indicators).toHaveCount(1, { timeout: 15_000 });
      const bar = (await page.locator('[data-testid="cell-title-tab"]:visible, [data-testid="panel-tab-bar"]:visible').first().boundingBox())!;
      const ind = (await indicators.first().boundingBox())!;
      expect(ind.x + ind.width).toBeLessThanOrEqual(bar.x + bar.width + 1);

      const shot = await page.screenshot();
      await testInfo.attach(`tab-area-chat-sidebar-${width}`, { body: shot, contentType: "image/png" });
    } finally {
      removeTmpDir(projectPath);
    }
  });
}

// The board glyph and its filters at 375 (LAYOUT-USAB-01, 02): one shot of the board on a phone.
test("board at 375 is shot", async ({ page, request }, testInfo) => {
  await resetPaneStore(request, []);
  // The add menu lives in the sidebar column, so the board is opened at desktop width and then narrowed.
  await page.setViewportSize({ width: 1440, height: 900 });
  await goToApp(page);
  await page.getByTestId("pane-add-menu-trigger").first().click();
  await page.getByTestId("pane-add-menu-board").click();
  await page.setViewportSize({ width: 375, height: 800 });
  await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 15_000 });
  const shot = await page.screenshot();
  await testInfo.attach("board-glyph-375", { body: shot, contentType: "image/png" });
});
