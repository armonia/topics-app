import { test } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { dropRowScene, openRowScene, seedRowScene, type RowScene } from "./helpers/row-scene";
hermetic(test);
let scene: RowScene;
test.beforeAll(async ({ request }) => { scene = await seedRowScene(request); });
test.afterAll(async ({ request }) => { if (scene) await dropRowScene(request, scene); });
for (const w of [375, 768, 1440, 3440]) test(`column ${w}`, async ({ page, request }) => {
  await page.setViewportSize({ width: w, height: 900 });
  await openRowScene(page, request, scene, { width: w });
  await page.waitForTimeout(1200);
  await page.screenshot({ path: `test-results/proof/column-${w}.jpg`, type: "jpeg", quality: 80 });
});
