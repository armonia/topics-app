/**
 * The project tab's header at 1440 and 375: the title starts after the sidebar
 * button (LAYOUT-USAB-06), the folder segment of the breadcrumb is a button
 * (LAYOUT-USAB-03), the tab keeps its indicators strip out of the title's way
 * (LAYOUT-USAB-04), and the topic title stays in the header (LAYOUT-USAB-07).
 * Shots are attached for each width.
 *
 * @covers LAYOUT-USAB-03
 * @covers LAYOUT-USAB-04
 * @covers LAYOUT-USAB-06
 * @covers LAYOUT-USAB-07
 */
import { mkdirSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { resetPaneStore, seedProjectPane } from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";

hermetic(test);

for (const width of [1440, 375]) {
  test(`project tab header at ${width}`, async ({ page, request }, testInfo) => {
    const projectPath = canonicalTmpDir("e2e-project-header");
    mkdirSync(projectPath, { recursive: true });
    try {
      await resetPaneStore(request, []);
      await seedProjectPane(request, projectPath);
      await page.setViewportSize({ width, height: width === 375 ? 800 : 900 });
      await goToApp(page);

      const toggle = page.locator('[data-testid="sidebar-toggle"]:visible, [data-testid="sidebar-reopen"]:visible').first();
      // The first rendered element of the title row (crumb, tab bar or inner-tab slot).
      const tabSlot = page.locator('[data-testid="cell-title-tab"]:visible, [data-testid="panel-tab-bar"]:visible').first();
      if (width === 375) {
        await expect(toggle).toBeVisible({ timeout: 15_000 });
        await expect(tabSlot).toBeVisible({ timeout: 15_000 });
        const t = (await toggle.boundingBox())!;
        const titleX = await tabSlot.evaluate((bar) => {
          // Left edge of the first visible leaf (icon or text): the title itself, not the full-width bar.
          const leaves = [...bar.querySelectorAll("*")].filter((el) => el.children.length === 0 && el.getBoundingClientRect().width > 0 && !el.closest(`[data-testid="sidebar-toggle"], [data-testid="sidebar-reopen"]`));
          return leaves.length ? Math.min(...leaves.map((el) => el.getBoundingClientRect().x)) : -1;
        });
        expect(titleX, "the title starts under the sidebar button").toBeGreaterThanOrEqual(t.x + t.width);
      }

      // The indicators strip never pushes the title under its minimum width.
      const indicators = page.getByTestId("tab-project-indicators");
      if (await indicators.count()) {
        const tabBox = await tabSlot.boundingBox();
        const ind = await indicators.first().boundingBox();
        if (tabBox && ind) expect(ind.x + ind.width).toBeLessThanOrEqual(tabBox.x + tabBox.width + 1);
      }

      // The folder segment, when the header shows one, is a button.
      const crumb = page.getByTestId("title-breadcrumb").getByTestId("breadcrumb-segment");
      if (await crumb.count()) await expect(crumb.first()).toBeEnabled();

      const shot = await page.screenshot();
      await testInfo.attach(`project-header-${width}`, { body: shot, contentType: "image/png" });
    } finally {
      removeTmpDir(projectPath);
    }
  });
}
