/**
 * THE THREE THINGS A TABLET HAS TO DO, AT THE THREE SIZES IT COMES IN.
 *
 * Upright small, upright large and lying small: the column's edge moves under a
 * finger and is remembered, the field stays above the on-screen keyboard, and
 * the file panel opens and closes without moving the chat. 1024x768 is the one
 * that lay outside: there the panel was still a column beside the work.
 *
 * No headless engine draws a keyboard: the visual viewport is shortened the way
 * iOS does it (see `on-screen-keyboard.spec.ts`).
 *
 * @covers TOUCH-EDGE-01
 * @covers LAYOUT-PANEL-OVER-01
 * @covers KEYBOARD-01
 */
import { mkdirSync } from "node:fs";
import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { drawFinger } from "./helpers/finger";
import { waitForLayoutSettled } from "./helpers/layout";
import { dropTabletScene, seedTabletScene, stubTabletWork, type TabletScene } from "./helpers/tablet-scene";

hermetic(test);
const TABLETS = [
  { width: 768, height: 1024, aboveKeyboard: 660 },
  { width: 834, height: 1194, aboveKeyboard: 768 },
  { width: 1024, height: 768, aboveKeyboard: 380 },
] as const;
const COLUMN = "[data-sidebar]";
const LINE = 256;
const SHOTS = "test-results/visual-proof";
let scene: TabletScene;

test.beforeAll(async ({ request }) => { scene = await seedTabletScene(request); });
test.afterAll(async ({ request }) => { await dropTabletScene(request, scene); });

async function openChat(page: Page): Promise<Locator> {
  await stubTabletWork(page, scene);
  await goToApp(page);
  await page.getByRole("treeitem", { name: new RegExp(scene.topicName) }).first().click();
  // The goal, the sub-agents and the files are behind one row over the field.
  await expect(page.getByTestId("chat-work-toggle")).toBeVisible({ timeout: 20_000 });
  await waitForLayoutSettled(page, COLUMN);
  return page.locator(`[data-chat-topic-id="${scene.topicId}"]`);
}

const columnRight = (page: Page) => page.locator(COLUMN).evaluate((el) => Math.round(el.getBoundingClientRect().right));
const place = async (at: Locator) => {
  const { x, width } = (await at.boundingBox())!;
  return { x: Math.round(x), width: Math.round(width) };
};

for (const { width, height, aboveKeyboard } of TABLETS) {
  test.describe(`${width}x${height}, with a finger`, () => {
    test.use({ hasTouch: true, isMobile: true, viewport: { width, height } });

    test("the column's edge follows the finger and keeps its width after a reload", async ({ page }) => {
      await openChat(page);
      await expect(page.getByTestId("column-grip").getByTestId("edge-grip-mark")).toBeVisible();
      await drawFinger(page, [[LINE + 20, 420], [LINE + 90, 424]]);
      expect(await columnRight(page)).toBe(LINE + 70);
      await page.reload();
      await expect.poll(() => columnRight(page)).toBe(LINE + 70);
    });

    test("the field stays above the on-screen keyboard", async ({ page }) => {
      const chat = await openChat(page);
      const field = chat.locator("textarea").first();
      await field.tap();
      await expect(field).toBeFocused();
      await page.evaluate((left) => {
        const vv = window.visualViewport!;
        Object.defineProperty(vv, "height", { configurable: true, value: left });
        vv.dispatchEvent(new Event("resize"));
      }, aboveKeyboard);
      await expect.poll(async () => {
        const box = (await field.boundingBox())!;
        return box.y >= 0 && box.height > 0 && box.y + box.height <= aboveKeyboard;
      }, { message: "the whole field is in what the keyboard leaves" }).toBe(true);
    });

    test("the file panel opens over the chat and closes, and the chat stays where it is", async ({ page }) => {
      const chat = await openChat(page);
      const panel = page.getByTestId("project-sidebar");
      await expect(panel).toBeHidden();
      const rest = await place(chat);
      await page.getByRole("button", { name: "File", exact: true }).first().tap();
      await expect(panel).toBeVisible();
      expect(await place(chat)).toEqual(rest);
      const scrim = page.getByTestId("project-sidebar-scrim");
      const box = (await scrim.boundingBox())!;
      await scrim.tap({ position: { x: box.width - 20, y: box.height / 2 } });
      await expect(panel).toBeHidden();
      expect(await place(chat)).toEqual(rest);
    });
  });
}

/** The pictures of the design-system gate (`visual-proof.json`): the four widths, light and dark. */
for (const size of [
  { width: 375, height: 812, finger: true },
  { width: 768, height: 1024, finger: true },
  { width: 1440, height: 900, finger: false },
  { width: 3440, height: 1440, finger: false },
]) {
  test.describe(`pictures at ${size.width}`, () => {
    test.use({ hasTouch: size.finger, isMobile: size.finger, viewport: { width: size.width, height: size.height } });

    for (const scheme of ["light", "dark"] as const) {
      test(`the chat with the row of its work, ${scheme}`, async ({ page }) => {
        mkdirSync(SHOTS, { recursive: true });
        await page.emulateMedia({ colorScheme: scheme });
        // The phone's drawer closed, or it covers the chat.
        await page.addInitScript(() => localStorage.setItem("topics-mobile-drawer-collapsed", "1"));
        await stubTabletWork(page, scene);
        await page.goto(`/topic/${scene.topicId}`);
        await expect(page.getByTestId("chat-work-toggle")).toBeVisible({ timeout: 20_000 });
        await page.screenshot({ path: `${SHOTS}/tablet-chat-${size.width}-${scheme}.png`, animations: "disabled" });
      });
    }
  });
}
