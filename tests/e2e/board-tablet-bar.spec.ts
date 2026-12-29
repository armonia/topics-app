/**
 * board-tablet-bar.spec.ts - the board's bar between a phone and a desktop, with eight projects and the sidebar open.
 *
 * Its controls need about 1050px and a tablet leaves it 578 to 944: they ran past the edge (310px at 834) and the search
 * was cut to a few letters. They stand on the title's bar, which folds what has no room (CHROME-UNDER-04). Each case prints what it measured and takes its picture BEFORE it judges, so the same file run on the old
 * bar gives the «before».
 *
 * @covers KANBAN-TABLET-BAR-01, KANBAN-SEARCH-ROOM-01
 */
import { expect, type Locator, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { test } from "./fixtures/layout.fixture";
import { hermetic } from "./fixtures/hermetic";
import { resetPaneStore } from "./helpers/api-fixtures";
import { addSceneProjects, openSceneBoard, seedBoardScene, type BoardScene } from "./helpers/board-scene";
import { closeBoardSheet, openBoardSheet } from "./helpers/board-sheet";

hermetic(test);
test.describe.configure({ timeout: 120_000 });

const SHOTS = "test-results/board-tablet";
/** The app as it comes: the name alone on the bar. A strip of tabs takes its own room from the commands. */
const TABS_AT_THE_SIDE = { "app-settings": JSON.stringify({ tabsPosition: "side" }) };
const SIZES = [{ width: 834, height: 1194 }, { width: 1024, height: 768 }, { width: 1200, height: 800 }];

let scene: BoardScene;
let more: { dispose: () => Promise<void> };
test.beforeAll(async ({ request }) => {
  mkdirSync(SHOTS, { recursive: true });
  scene = await seedBoardScene(request, "tablet-bar");
  more = await addSceneProjects(request, ["agenda", "blog", "corsi", "negozio", "turni"]);
});
test.afterAll(async ({ request }) => { await more.dispose().catch(() => {}); await scene.dispose(request); });
test.beforeEach(async ({ request }) => { await resetPaneStore(request, []); });

/** The visible controls of a surface that leave it, or the window, by more than half a pixel; and the ones under a finger's size. */
const controls = (surface: Locator) => surface.evaluate((root) => {
  const edge = root.getBoundingClientRect();
  const out: string[] = [];
  const small: string[] = [];
  for (const el of root.querySelectorAll<HTMLElement>('button, input, [role="slider"]')) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || getComputedStyle(el).visibility === "hidden") continue;
    const name = `${el.dataset.testid ?? el.title ?? ""} ${Math.round(r.left)}-${Math.round(r.right)} ${Math.round(r.width)}x${Math.round(r.height)}`;
    if (r.left < edge.left - 0.5 || r.right > Math.min(edge.right, window.innerWidth) + 0.5) out.push(name);
    if (r.height < 43.5 || r.width < 43.5) small.push(name);
  }
  return { out, small };
});

const bar = (page: Page) => page.getByTestId("board-toolbar");
const room = (page: Page) => bar(page).evaluate((el) => {
  const input = el.querySelector<HTMLInputElement>('[data-testid="filter-token-input"]')!;
  const ctx = document.createElement("canvas").getContext("2d")!;
  const cs = getComputedStyle(input);
  ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
  return { bar: el.clientWidth, over: el.scrollWidth - el.clientWidth, field: input.clientWidth, hint: ctx.measureText(input.placeholder).width };
});

for (const pointer of ["finger", "mouse"] as const) {
  test.describe(`with a ${pointer}`, () => {
    test.use({ hasTouch: pointer === "finger" });

    for (const size of SIZES) {
      test(`at ${size.width} the bar fits, the hint is whole, and one tap shows the rest`, async ({ page }) => {
        test.info().annotations.push({ type: "spec", description: "KANBAN-TABLET-BAR-01" });
        await page.setViewportSize(size);
        await openSceneBoard(page, "all", TABS_AT_THE_SIDE);
        await expect(page.getByTestId("filter-token-input")).toBeVisible();
        await expect(page.locator("[data-task-card]").first()).toBeVisible();
        const m = await room(page);
        const c = await controls(bar(page));
        console.log(`tablet-bar ${pointer} ${size.width} ${JSON.stringify({ ...m, out: c.out.length, small: c.small.length })}`);
        await page.screenshot({ path: `${SHOTS}/${pointer}-${size.width}.png`, animations: "disabled" });
        expect(m.bar, "the sidebar is open beside the board").toBeLessThan(size.width - 200);
        expect(m.over, "the bar does not scroll sideways").toBeLessThanOrEqual(0);
        expect(c.out, "every control of the bar is whole").toEqual([]);
        expect(m.field, "the hint is not cut").toBeGreaterThanOrEqual(m.hint);
        if (pointer === "finger") expect(c.small, "targets in the bar").toEqual([]);

        await openBoardSheet(page);
        const sheet = page.getByTestId("board-filters-sheet");
        await page.screenshot({ path: `${SHOTS}/${pointer}-${size.width}-sheet.png`, animations: "disabled" });
        for (const id of ["board-channel-filter", "board-needs-me", "board-hide-in-progress", "board-density", "board-group-by", "board-done-toggle", "delivery-badge"]) {
          await expect(sheet.getByTestId(id), id).toBeVisible();
        }
        const cut = await sheet.getByTestId("board-group-by").evaluate((el) => Math.max(...[el, ...el.querySelectorAll("span")].filter((n) => getComputedStyle(n).display !== "inline").map((n) => n.scrollWidth - n.clientWidth)));
        expect(cut, "«Raggruppa per» is whole").toBeLessThanOrEqual(1);
        await expect(bar(page).getByTestId("board-preset-mine"), "«For you» stays on the bar").toBeVisible();
        // Each of the two has one place, in the bar or in the sheet.
        await expect(page.getByTestId("board-view-selector")).toHaveCount(1);
        await expect(page.getByTestId("filter-project-chip")).toHaveCount(1);
        const s = await controls(sheet);
        expect(s.out, "every control of the sheet is whole").toEqual([]);
        if (pointer === "finger") expect(s.small, "targets in the sheet").toEqual([]);
        const box = (await sheet.boundingBox())!;
        expect(box.y).toBeGreaterThanOrEqual(0);
        expect(box.y + box.height).toBeLessThanOrEqual(size.height + 1);

        // A filter that is on shows with the sheet closed.
        await sheet.getByTestId("board-hide-in-progress").click();
        await closeBoardSheet(page);
        await expect(page.getByTestId("board-filters-count")).toHaveText("1");
      });
    }
  });
}

test("a menu of the sheet opens and closes on its own, and tokens stay inside the field", async ({ page }) => {
  test.info().annotations.push({ type: "spec", description: "KANBAN-TABLET-BAR-01" });
  await page.setViewportSize(SIZES[0]!);
  await openSceneBoard(page, "forYou", TABS_AT_THE_SIDE);
  await expect(bar(page).getByTestId("board-preset-mine"), "the bar itself says that «For you» is on").toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("board-filters-count")).toHaveCount(0);
  await bar(page).getByTestId("board-preset-all").click();
  await openBoardSheet(page);
  const sheet = page.getByTestId("board-filters-sheet");
  await sheet.getByTestId("filter-project-chip").click();
  await page.getByRole("option", { name: /^agenda/ }).click();
  await page.keyboard.press("Escape");
  await expect(sheet, "Escape closed the list, not the sheet that holds it").toBeVisible();
  await closeBoardSheet(page);
  await page.getByTitle("Impostazioni auto-dispatch").click();
  const settings = page.getByTestId("board-settings-menu");
  await expect(settings).toBeInViewport({ ratio: 0.99 });
  await page.keyboard.press("Escape");
  await expect(settings).toHaveCount(0);
  await expect(page.getByTestId("board-filters-count")).toHaveText("1");

  const input = page.getByTestId("filter-token-input");
  for (const word of ["Alta", "Bassa", "Urgente"]) {
    await input.fill(word.toLowerCase());
    await page.getByRole("option", { name: new RegExp(`^${word}`) }).first().click();
  }
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("filter-token-field").getByRole("button")).toHaveCount(3);
  await page.screenshot({ path: `${SHOTS}/tokens-834.png`, animations: "disabled" });
  expect((await room(page)).over, "three tokens do not push the bar").toBeLessThanOrEqual(0);
  await page.getByTestId("filter-reset").click();
  await expect(page.getByTestId("board-filters-count")).toHaveCount(0);
});

test("with the tabs in a strip the commands never cut a tab's name, at any width", async ({ page }) => {
  test.info().annotations.push({ type: "spec", description: "KANBAN-SEARCH-ROOM-01" });
  await openSceneBoard(page, "all");
  const seen: { width: number; tab: number; cut: number; over: number }[] = [];
  for (let width = 834; width <= 1794; width += 40) {
    await page.setViewportSize({ width, height: 800 });
    await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 0)))));
    seen.push({ width, ...await page.locator('[data-tab-list] > [role="tab"][data-active="true"]').evaluate((tab) => {
      const name = tab.querySelector<HTMLElement>('[data-testid="pane-tab-label"]')!;
      const row = document.querySelector<HTMLElement>('[data-testid="board-toolbar"]')!;
      return { tab: Math.round(tab.getBoundingClientRect().width), cut: name.scrollWidth - name.clientWidth, over: Math.max(0, Math.round(row.getBoundingClientRect().right - innerWidth)) };
    }) });
  }
  console.log(`strip-name ${JSON.stringify(seen)}`);
  expect(seen.filter((s) => s.cut > 0 || s.tab < 190), "widths where the tab is cut").toEqual([]);
  expect(seen.filter((s) => s.over > 0), "widths where the bar runs past the edge").toEqual([]);
});

test("at 1440, as the app comes, the first project is on the bar even with a long name", async ({ page }) => {
  test.info().annotations.push({ type: "spec", description: "KANBAN-SEARCH-ROOM-01" });
  await more.dispose();
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSceneBoard(page, "all", TABS_AT_THE_SIDE);
  await expect(page.locator('[data-testid^="project-filter-chip-app-prenotazioni"]')).toBeVisible();
  const over = await bar(page).evaluate((el) => {
    const name = document.querySelector('[data-testid="cell-title-tab"]')!.getBoundingClientRect();
    return { right: el.getBoundingClientRect().right - innerWidth, left: name.right - el.getBoundingClientRect().left };
  });
  expect(over.right, "nothing past the edge").toBeLessThanOrEqual(0);
  expect(over.left, "nor over the board's name").toBeLessThanOrEqual(0);
});
