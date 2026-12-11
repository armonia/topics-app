// Temporary: captures the PanelGrid visual proof at the four widths, then is deleted.
import { test, expect } from "@playwright/test";
import { createTopic, deleteTopic } from "../e2e/helpers/api-fixtures";
import { E2E_BASE } from "../e2e/helpers/test-server";
import { hermetic } from "../e2e/fixtures/hermetic";
hermetic(test);
test("proof", async ({ page, request }) => {
  test.skip(test.info().project.name !== "visual-desktop");
  const id = (await createTopic(request, "Preventivo cliente")).id;
  for (const w of [375, 768, 1440, 3440]) {
    await page.setViewportSize({ width: w, height: w > 1000 ? 900 : 812 });
    await page.goto(`${E2E_BASE}/tab/chat/${id}`);
    await expect(page.getByText("Preventivo cliente").first()).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: `tests/visual/__screenshots__/proof/review-${w}.png` });
  }
  await deleteTopic(request, id);
});
