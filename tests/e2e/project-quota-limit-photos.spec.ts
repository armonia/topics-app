/**
 * PHOTOS OF THE CONSUMPTION LIMIT (project quota, card 64b1f052).
 *
 * The project menu «Limite di consumo» before a limit is chosen (the 10% default
 * shown as APPLIED, with the "applied by default" caption) and after choosing None
 * (a person's explicit choice, which writes the row), and the default field in
 * Settings, each at 375, 1440 and 3440 px. The project is a seeded scene and
 * the limit route is real, so a click really writes the row.
 *
 * Mutation: with the menu showing the default as merely proposed (nothing
 * selected), the «before» assertion (10% checked) is red.
 *
 * @covers USAGE-31
 */
import { openProjectUsage } from "./helpers/project-usage-level";
import { expect, test, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { resetPaneStore } from "./helpers/api-fixtures";
import { openSceneInSidebar, seedScene, type Scene } from "./helpers/shot-scene";
import { goToApp } from "./helpers";
import { canonicalTmpRoot } from "./helpers/test-server";
import { projectRow } from "./helpers/project-row";

hermetic(test);
test.describe.configure({ mode: "serial", timeout: 150_000 });

const WIDTHS = [{ w: 375, h: 812 }, { w: 1440, h: 900 }, { w: 3440, h: 1440 }] as const;

async function openProjectMenu(page: Page, name: string) {
  const row = projectRow(page, name);
  await expect(row).toBeVisible({ timeout: 30_000 });
  await row.click({ button: "right" });
  await openProjectUsage(page);
  const limit = page.getByTestId("project-quota-limit");
  await expect(limit).toBeVisible({ timeout: 10_000 });
  return limit;
}

test.describe("consumption limit photos", () => {
  let scene: Scene | null = null;

  // A fresh scene per test: a written limit row is a choice that cannot be unwritten, and «before» needs a project nobody configured.
  test.beforeEach(async ({ request }) => {
    scene = await seedScene(request, `${canonicalTmpRoot()}/e2e-quota-photos-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`);
    await resetPaneStore(request, []);
    await openSceneInSidebar(request, scene);
  });
  test.afterEach(async ({ request }) => { await scene?.cleanup(request); scene = null; });

  for (const { w, h } of WIDTHS) {
    test(`project menu before (default applied) and after choosing None at ${w}px`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width: w, height: h });
      await goToApp(page);
      const limit = await openProjectMenu(page, "acme-web");
      await expect(page.getByTestId("project-quota-proposal")).toBeVisible();
      await expect(limit.getByRole("radio", { name: "10%" })).toHaveAttribute("aria-checked", "true");
      await page.screenshot({ path: testInfo.outputPath(`menu-before-${w}.png`) });
      await testInfo.attach(`menu-before-${w}`, { path: testInfo.outputPath(`menu-before-${w}.png`), contentType: "image/png" });

      const write = page.waitForResponse((r) => r.url().includes("/api/projects/quota-limit") && r.request().method() === "POST");
      await limit.getByRole("radio", { name: /^(Nessuno|None)$/ }).click();
      expect((await write).ok()).toBe(true);
      await expect(limit.getByRole("radio", { name: /^(Nessuno|None)$/ })).toHaveAttribute("aria-checked", "true");
      await page.screenshot({ path: testInfo.outputPath(`menu-after-${w}.png`) });
      await testInfo.attach(`menu-after-${w}`, { path: testInfo.outputPath(`menu-after-${w}.png`), contentType: "image/png" });
    });

    test(`Settings default field at ${w}px`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width: w, height: h });
      await goToApp(page);
      await expect(page.locator('[aria-label="Topics sidebar"]').first()).toBeVisible({ timeout: 20_000 });
      const section = page.getByTestId("quota-default-section");
      await expect(async () => {
        if (await section.isVisible()) return;
        await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-home", { detail: { home: "quota" } })));
        await expect(section).toBeVisible({ timeout: 3_000 });
      }).toPass({ timeout: 20_000 });
      await page.screenshot({ path: testInfo.outputPath(`settings-${w}.png`) });
      await testInfo.attach(`settings-${w}`, { path: testInfo.outputPath(`settings-${w}.png`), contentType: "image/png" });
    });
  }
});
