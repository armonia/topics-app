/**
 * The levels of a menu: one width through all of them, opened on the way of the
 * pointer, and a way back one step at a time.
 *
 * @covers MENU-01 @covers MENU-02
 */
import { test, expect, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { cleanupAll, createTopic, resetPaneStore } from "./helpers/api-fixtures";
import { goToApp } from "./helpers";
import { expectConstantWidth } from "./helpers/menu-width";

hermetic(test);

// Eighty characters, one of them with no space to break at.
const LONG = "Preparare la presentazione trimestrale per il consiglio con numeri e grafici-2026";
const topics: string[] = [];

test.beforeAll(async ({ request }) => {
  for (const name of [LONG, "Rivedere il contratto di fornitura"]) topics.push((await createTopic(request, name)).id);
});
test.afterAll(async ({ request }) => { await cleanupAll(request, { topics }); });
test.beforeEach(async ({ request }) => { await resetPaneStore(request, topics); });

const row = (page: Page) => page.getByRole("treeitem", { name: LONG });
const menu = (page: Page) => page.getByRole("menu", { name: `Azioni per ${LONG}` });
const item = (page: Page, id: string) => page.getByTestId(`topic-menu-${id}`);
const level = (page: Page, id: string) => page.getByTestId(`topic-menu-${id}-menu`);

async function openMenu(page: Page) {
  await goToApp(page);
  await expect(row(page)).toBeVisible({ timeout: 15_000 });
  await row(page).click({ button: "right" });
  await expect(menu(page)).toBeVisible();
}

test("MENU-01: every level of the chat menu has the width of the menu, with a name of 80 characters", async ({ page }) => {
  test.info().annotations.push({ type: "spec", description: "MENU-01" });
  await openMenu(page);
  const hover = (id: string) => async () => { await item(page, id).hover(); return level(page, id); };
  const width = await expectConstantWidth([
    { name: "the menu", open: async () => menu(page) },
    { name: "Colore", open: hover("colour") },
    { name: "Disposizione", open: hover("layout") },
    { name: "Sposta", open: hover("move") },
    { name: "the menu again", open: async () => menu(page) },
  ]);
  expect(width).toBe(240);
  // Archiving is a question of the app, not a wider step of the menu.
  await menu(page).getByRole("menuitem", { name: "Archivia" }).click();
  const dialog = page.getByRole("dialog", { name: "Archiviare il topic?" });
  await expect(dialog).toContainText(LONG);
  await expect(page.getByRole("menu")).toHaveCount(0);
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  await dialog.getByRole("button", { name: "Annulla" }).click();
});

test("MENU-02: a diagonal towards the level crosses other rows and does not lose it", async ({ page }) => {
  test.info().annotations.push({ type: "spec", description: "MENU-02" });
  await openMenu(page);
  await item(page, "layout").hover();
  await expect(level(page, "layout")).toBeVisible();
  const from = (await item(page, "layout").boundingBox())!;
  const crossed = (await item(page, "move").boundingBox())!;
  const panel = (await level(page, "layout").boundingBox())!;
  const start = { x: from.x + from.width * 0.5, y: from.y + from.height / 2 };
  const end = { x: panel.x + 12, y: panel.y + panel.height - 14 };
  await page.mouse.move(start.x, start.y);
  // The straight line really does run over the row below, slower than the 100 ms
  // after which that row would open its own level.
  const steps = 24;
  let entered = 0;
  let over = 0;
  for (let i = 1; i <= steps; i++) {
    const x = start.x + ((end.x - start.x) * i) / steps;
    const y = start.y + ((end.y - start.y) * i) / steps;
    await page.mouse.move(x, y);
    if (y > crossed.y && y < crossed.y + crossed.height && x < crossed.x + crossed.width) {
      entered ||= Date.now();
      over = Date.now() - entered;
    }
    // A hand takes a few frames per step: without them the path is a teleport.
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  }
  expect(over, "the path crosses the row below for longer than its delay").toBeGreaterThan(100);
  await expect(level(page, "layout")).toBeVisible();
  await expect(level(page, "move")).toHaveCount(0);

  // Resting on the other row is a choice: its level opens and takes over.
  await item(page, "move").hover();
  await expect(level(page, "move")).toBeVisible();
  await expect(level(page, "layout")).toHaveCount(0);
});

test("MENU-02b: there and back with the keyboard alone, one level per key", async ({ page }) => {
  test.info().annotations.push({ type: "spec", description: "MENU-02" });
  await goToApp(page);
  await expect(row(page)).toBeVisible({ timeout: 15_000 });
  await row(page).focus();
  await page.keyboard.press("Shift+F10");
  await expect(menu(page)).toBeVisible();
  await page.keyboard.press("Home");
  for (let i = 0; i < 12 && !(await item(page, "colour").evaluate((el) => el === document.activeElement)); i++) {
    await page.keyboard.press("ArrowDown");
  }
  await expect(item(page, "colour")).toBeFocused();

  // In with the right arrow, out with the left one.
  await page.keyboard.press("ArrowRight");
  await expect(level(page, "colour").getByRole("button").first()).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(level(page, "colour")).toHaveCount(0);
  await expect(item(page, "colour")).toBeFocused();

  // Out with Escape: one level, then the menu, then the row it was opened on.
  await item(page, "move").focus();
  await page.keyboard.press("ArrowRight");
  const search = level(page, "move").getByRole("textbox");
  await expect(search).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(level(page, "move").getByRole("menuitem").first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(level(page, "move")).toHaveCount(0);
  await expect(menu(page)).toBeVisible();
  await expect(item(page, "move")).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(search).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(item(page, "move"), "an empty search gives the left arrow back").toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu(page)).toHaveCount(0);
  await expect(row(page)).toBeFocused();
});

test.describe("with no room beside the menu", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: false, isMobile: false });

  test("MENU-02c: the level steps inside, same width, and «‹» leads back", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "MENU-02" });
    await openMenu(page);
    const box = (await menu(page).boundingBox())!;
    await item(page, "move").click();
    const inside = level(page, "move");
    await expect(inside).toHaveAttribute("data-level", "inside");
    await expect(item(page, "move")).toBeHidden();
    const now = (await menu(page).boundingBox())!;
    expect(now.width).toBe(box.width);
    expect(await menu(page).evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    await expect(inside.getByTestId("level-back")).toHaveText("Sposta");
    await inside.getByTestId("level-back").click();
    await expect(inside).toHaveCount(0);
    await expect(item(page, "move")).toBeFocused();
    // Escape is the same step back.
    await item(page, "colour").click();
    await expect(level(page, "colour")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(level(page, "colour")).toHaveCount(0);
    await expect(menu(page)).toBeVisible();
  });
});
