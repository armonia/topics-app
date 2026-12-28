/**
 * THE EDGES MOVE UNDER A FINGER.
 *
 * From an iPad (27/12): «maybe the sidebar needs a handle». It had one: 12px
 * wide, invisible at rest, listening to the mouse alone. The same was true of
 * the file panel's edge and of the splits. Now one path takes them all
 * (`client/src/lib/edgeGrip.ts`), a mark says where, and the finger starts
 * anywhere in the 44 around the line without costing the rows a tap or the
 * list its scroll. A mouse sees no mark and drags as before.
 *
 * @covers TOUCH-EDGE-01
 */
import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { drawFinger } from "./helpers/finger";
import { dropTabletScene, seedTabletScene, stubTabletWork, type TabletScene } from "./helpers/tablet-scene";
import { waitForLayoutSettled } from "./helpers/layout";

hermetic(test);
const LYING = { width: 1194, height: 834 };
const COLUMN = "[data-sidebar]";
const LINE = 256;
let scene: TabletScene;

test.beforeAll(async ({ request }) => { scene = await seedTabletScene(request); });
test.afterAll(async ({ request }) => { await dropTabletScene(request, scene); });
test.beforeEach(async ({ page }) => {
  await stubTabletWork(page, scene);
  await goToApp(page);
  await expect(page.getByTestId("project-sidebar")).toBeVisible({ timeout: 15_000 });
  await waitForLayoutSettled(page, COLUMN);
});

const visibleWidth = (page: Page) => page.locator(COLUMN).evaluate((el) => Math.round(el.getBoundingClientRect().right));
const contentLeft = (page: Page) => page.locator(".content-flip-layer").evaluate((el) => Math.round(el.getBoundingClientRect().left));

test.describe("with a finger", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: LYING });

  test("the mark is there at rest, and the finger widens and narrows the column from beside the line", async ({ page }) => {
    const mark = page.getByTestId("column-grip").getByTestId("edge-grip-mark");
    await expect(mark).toBeVisible();
    const box = (await mark.boundingBox())!;
    expect(Math.abs(box.x + box.width / 2 - LINE), "the mark is on the line").toBeLessThanOrEqual(1);
    // 20 to the right of the line, over the panel: inside the 44.
    await drawFinger(page, [[LINE + 20, 420], [LINE + 90, 424]], {
      during: async () => {
        expect(await visibleWidth(page), "the column is under the finger while it moves").toBe(LINE + 70);
        expect(await contentLeft(page), "and what is beside it goes along").toBe(LINE + 70);
      },
    });
    expect(await visibleWidth(page)).toBe(LINE + 70);
    // 20 to the left of it, over a row.
    await drawFinger(page, [[LINE + 50, 420], [LINE + 10, 420]]);
    expect(await visibleWidth(page)).toBe(LINE + 30);
    await page.reload();
    await expect.poll(() => visibleWidth(page), { message: "the width is remembered" }).toBe(LINE + 30);
  });

  test("past the narrowest it closes, and from the border of the screen it comes back at its width", async ({ page }) => {
    await drawFinger(page, [[LINE, 420], [LINE + 44, 420]]);
    await drawFinger(page, [[LINE + 44, 420], [120, 420]]);
    await expect.poll(() => visibleWidth(page)).toBeLessThanOrEqual(0);
    await expect.poll(() => contentLeft(page)).toBe(0);
    const grip = page.getByTestId("column-grip");
    await expect(grip).toHaveAttribute("data-column", "closed");
    await expect(grip.getByTestId("edge-grip-mark")).toBeVisible();
    // A short pull is a change of mind.
    await drawFinger(page, [[12, 420], [60, 420]]);
    await expect.poll(() => visibleWidth(page)).toBeLessThanOrEqual(0);
    await drawFinger(page, [[12, 420], [240, 420]]);
    await expect.poll(() => visibleWidth(page), { message: "it opens at the width it had" }).toBe(LINE + 44);
    await expect.poll(() => contentLeft(page)).toBe(LINE + 44);
  });

  test("beside the line a tap is still the row's, and an upright finger still scrolls", async ({ page, browserName }) => {
    const row = page.getByRole("treeitem", { name: /Preventivo per la fiera/ }).first();
    const at = (await row.boundingBox())!;
    await page.touchscreen.tap(LINE - 14, at.y + at.height / 2);
    await expect(row).toHaveAttribute("aria-selected", "true");
    expect(await visibleWidth(page), "a tap moves no edge").toBe(LINE);
    // Only Chromium's finger is a real one, and only a real one scrolls (`drawFinger`).
    if (browserName !== "chromium") return;
    // Short enough for the column to overflow: a chat at rest is one line (LAYOUT-47).
    await page.setViewportSize({ width: LYING.width, height: 300 });
    const list = page.locator(`${COLUMN} .sidebar-column`);
    await expect.poll(() => list.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(40);
    await drawFinger(page, [[LINE - 14, 220], [LINE - 12, 100]]);
    await expect.poll(() => list.evaluate((el) => el.scrollTop), { message: "the list scrolled" }).toBeGreaterThan(20);
    expect(await visibleWidth(page), "and the edge stayed").toBe(LINE);
  });

  test("the file panel's edge moves the same way", async ({ page }) => {
    const panel = page.getByTestId("project-sidebar");
    const before = (await panel.boundingBox())!;
    await expect(panel.getByTestId("project-sidebar-resizer").getByTestId("edge-grip-mark")).toBeVisible();
    const line = before.x + before.width;
    await drawFinger(page, [[line + 14, 500], [line + 74, 500]]);
    await expect.poll(async () => Math.round((await panel.boundingBox())!.width)).toBe(before.width + 60);
  });

  test("the line between two panes moves under a finger too", async ({ page }) => {
    await page.getByRole("treeitem", { name: /Preventivo per la fiera/ }).first().click({ button: "right" });
    await page.getByRole("menuitem", { name: /^(Disposizione|Layout)$/ }).click();
    await page.getByRole("menuitem", { name: /destra|right/i }).first().click();
    const line = page.locator('[data-split-divider="row"]').filter({ visible: true }).first();
    await expect(line).toBeVisible();
    await expect(line.getByTestId("edge-grip-mark")).toBeVisible();
    const x = () => line.evaluate((el) => Math.round(el.getBoundingClientRect().left));
    const from = await x();
    // A mouse resting on the page speaks halfway through, with no button down: the drag is not its own.
    const mouse = () => page.evaluate(() => window.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, pointerType: "mouse", isPrimary: true, buttons: 0, clientX: 500, clientY: 500 })));
    await drawFinger(page, [[from + 12, 300], [from - 28, 300], [from - 68, 300]], { halfway: mouse });
    await expect.poll(async () => Math.abs((await x()) - (from - 80)), { message: "80 to the left, a pixel of rounding" }).toBeLessThanOrEqual(2);
  });
});

test.describe("with a mouse", () => {
  test.use({ viewport: LYING });

  test("no mark, and the drag is the one it was", async ({ page }) => {
    await expect(page.getByTestId("edge-grip-mark").first()).toBeHidden();
    await page.mouse.move(LINE, 420);
    await page.mouse.down();
    await page.mouse.move(LINE + 60, 420, { steps: 6 });
    await page.mouse.up();
    expect(await visibleWidth(page)).toBe(LINE + 60);
    // Closed, the border of the screen is nobody's.
    await page.mouse.move(LINE + 60, 420);
    await page.mouse.down();
    await page.mouse.move(100, 420, { steps: 6 });
    await page.mouse.up();
    await expect.poll(() => visibleWidth(page)).toBeLessThanOrEqual(0);
    await expect(page.getByTestId("column-grip")).toBeHidden();
  });
});
