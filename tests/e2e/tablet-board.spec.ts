/**
 * Upright, the board's toolbar is wider than the board: the columns, the
 * grouping and the deliveries were past its edge with nothing to say so. The
 * arrow that says it was a phone's alone (27/12).
 *
 * @covers KANBAN-TOOLBAR-TOUCH-01
 */
import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";

hermetic(test);
const UPRIGHT = { width: 834, height: 1194 };

async function openBoard(page: Page) {
  await goToApp(page);
  // The door a person uses: an event sent before the app listens is lost, and on WebKit that was one start in two.
  await page.getByTestId("sidebar-board-generale").click();
  const toolbar = page.getByTestId("board-toolbar");
  await expect(toolbar).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => toolbar.evaluate((el) => el.scrollWidth - el.clientWidth), { message: "the toolbar is wider than the board" }).toBeGreaterThan(40);
  return { toolbar, arrow: page.getByTestId("toolbar-overflow-affordance") };
}

test.describe("with a finger", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: UPRIGHT });

  test("an arrow says the toolbar goes on, until its end", async ({ page }) => {
    const { toolbar, arrow } = await openBoard(page);
    await expect(arrow).toBeVisible();
    await toolbar.evaluate((el) => { el.scrollLeft = el.scrollWidth; });
    await expect(arrow).toBeHidden();
  });
});

test.describe("with a mouse", () => {
  test.use({ viewport: UPRIGHT });

  test("no arrow, as before", async ({ page }) => {
    const { arrow } = await openBoard(page);
    await expect(arrow).toBeHidden();
  });
});
