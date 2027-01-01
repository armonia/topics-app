/** Pictures of the delivery, throwaway: the column at 288 on the desktop, and the phone at 375. */
import { test } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { setSidebarWidth } from "./helpers/identity-stub";
import { openProfileMenu } from "./helpers/open-perf-panel";
import { openPlace } from "./helpers/settings-section";

hermetic(test);
const PLACES = ["appearance", "sidebar", "notifications", "agents", "connections", "devices", "people", "system", "help", "changed"];
for (const scheme of ["light", "dark"] as const) for (const [width, height] of [[1440, 900], [375, 812]] as const) {
  test(`pictures ${scheme} ${width}`, async ({ page }, info) => {
    test.setTimeout(180_000);
    const dir = `test-results/visual-proof/delivery-${info.project.name}`; mkdirSync(dir, { recursive: true });
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    await page.setViewportSize({ width: 1440, height: 900 });
    await goToApp(page);
    await setSidebarWidth(page, 288);
    await page.setViewportSize({ width, height });
    await openProfileMenu(page);
    await page.waitForTimeout(1_500);
    await page.screenshot({ path: `${dir}/menu-${scheme}-${width}.png` });
    await page.keyboard.press("Escape");
    for (const place of PLACES) {
      await openPlace(page, place);
      await page.waitForTimeout(3_000);
      await page.screenshot({ path: `${dir}/${place}-${scheme}-${width}.png` });
    }
    await openPlace(page, "agents");
    await page.getByTestId("settings-body").locator('button[role="combobox"]:enabled').first().click();
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${dir}/list-${scheme}-${width}.png` });
  });
}
