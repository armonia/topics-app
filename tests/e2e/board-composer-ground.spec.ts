/**
 * The board's field floats over the cards: in the native app, whose window is
 * glass, its ground is almost full and their words are not read through its own
 * (seen on the live release of 29/12, dark, ground at 3.5%).
 *
 * `native-frost` is put on <html>, as the shell does at boot. The chat's field,
 * matched by the same rule until then, keeps its glass.
 *
 * Without the rule of `.input-glass` under `native-frost` (index.css) both
 * themes are red.
 *
 * @covers KANBAN-COMPOSER-GROUND-01
 */
import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { hermetic } from "./fixtures/hermetic";
import { openSceneBoard, seedBoardScene, type BoardScene } from "./helpers/board-scene";

hermetic(test);
test.describe.configure({ timeout: 90_000 });

let scene: BoardScene;
test.beforeAll(async ({ request }) => { scene = await seedBoardScene(request, "composer-ground"); });
test.afterAll(async ({ request }) => { await scene.dispose(request); });

/** The alpha of a computed colour, in any of the forms an engine writes it. */
const coverOf = (page: Page, selector: string) => page.locator(selector).first().evaluate((el) => {
  const paint = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
  paint.fillStyle = getComputedStyle(el).backgroundColor;
  paint.fillRect(0, 0, 1, 1);
  return paint.getImageData(0, 0, 1, 1).data[3]! / 255;
});

for (const theme of ["dark", "light"] as const) {
  test(`the field covers what is under it, ${theme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: theme });
    await page.setViewportSize({ width: 1280, height: 800 });
    await openSceneBoard(page, "all");
    await expect(page.getByTestId("board-task-composer")).toBeVisible();
    await page.evaluate((dark) => {
      document.documentElement.classList.add("native-frost");
      document.documentElement.classList.toggle("dark", dark);
      const chat = document.createElement("div");
      chat.innerHTML = '<div role="region" aria-label="x panel"><form id="chat-field" class="bg-surface">x</form></div>';
      document.body.append(chat);
    }, theme === "dark");
    // The ground changes with a transition.
    await expect.poll(() => coverOf(page, '[data-testid="board-task-composer"]')).toBeGreaterThanOrEqual(0.9);
    expect(await coverOf(page, "#chat-field"), "the chat's field keeps its glass").toBeLessThan(0.5);
    await page.screenshot({ path: test.info().outputPath(`board-field-${theme}.png`) });
  });
}
