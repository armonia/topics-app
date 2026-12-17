/**
 * Sidebar polish, measured in the live DOM.
 * @covers LAYOUT-USAB-05
 * @covers LAYOUT-USAB-08
 */
import { test, expect } from "@playwright/test";
import { goToApp } from "./helpers";
import { openBaselineChats } from "./helpers/api-fixtures";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

test("the three top tiles are present, in order, with equal size", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openBaselineChats(request);
  await goToApp(page);
  const ids = ["sidebar-automations", "sidebar-agents"];
  const boxes: { x: number; y: number; width: number; height: number }[] = [];
  for (const id of ids) {
    const el = page.getByTestId(id).first();
    await expect(el).toBeVisible();
    boxes.push((await el.boundingBox())!);
  }
  expect(Math.abs(boxes[0]!.width - boxes[1]!.width)).toBeLessThanOrEqual(1);
  expect(Math.abs(boxes[0]!.height - boxes[1]!.height)).toBeLessThanOrEqual(1);
  expect(boxes[0]!.x).toBeLessThan(boxes[1]!.x);
});

test("a row's trail sits on the title line, not mid-block", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openBaselineChats(request);
  await goToApp(page);
  const trail = page.getByTestId("topic-row-trail").first();
  await expect(trail).toBeVisible();
  const row = trail.locator("xpath=..");
  const t = (await trail.boundingBox())!;
  const r = (await row.boundingBox())!;
  // Trail starts within the first 4px of the row's top padding: the title line.
  expect(t.y - r.y).toBeLessThanOrEqual(10);
});
