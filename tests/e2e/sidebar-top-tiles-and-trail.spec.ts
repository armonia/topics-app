/**
 * Sidebar top tiles and row trail, measured in the live DOM (card 417e8c5e).
 *
 * @covers LAYOUT-USAB-05
 * @covers LAYOUT-USAB-08
 */
import { test, expect } from "@playwright/test";
import { goToApp } from "./helpers";
import { openBaselineChats } from "./helpers/api-fixtures";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

test("the Agents tile is always in the nav row, even with no agents", async ({ page }) => {
  await goToApp(page);
  const tile = page.getByTestId("sidebar-agents");
  await expect(tile).toBeVisible();
  const box = await tile.boundingBox();
  expect(box?.width ?? 0).toBeGreaterThan(40);
});

test("a row's time rides the title line, not the middle of the block", async ({ page, request }) => {
  await openBaselineChats(request);
  await goToApp(page);
  const trail = page.getByTestId("topic-row-trail").first();
  await expect(trail).toBeVisible();
  const row = trail.locator("xpath=ancestor::*[@data-row-name or .//*[@data-row-name]][1]");
  const name = row.locator("[data-row-name]").first();
  const t = await trail.boundingBox();
  const n = await name.boundingBox();
  expect(t && n).toBeTruthy();
  // The trail's vertical centre sits within the name line's box (+/- 4px).
  const trailMid = t!.y + t!.height / 2;
  expect(Math.abs(trailMid - (n!.y + n!.height / 2))).toBeLessThanOrEqual(4);
});
