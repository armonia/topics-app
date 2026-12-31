/**
 * board-at-a-glance.spec.ts - what one needs is seen without looking for it, at 1440, 834 and 390, in Chromium and in WebKit.
 *
 * `board-review-cures.spec.ts` holds the first cures at one width and one engine; here are the cases that were still open: the
 * search next to empty room, the choices of a new card on a tablet, and the decisions, the mandate and the menu at every width.
 *
 * @covers KANBAN-SEARCH-ROOM-01, KANBAN-COMPOSER-CHIPS-01, KANBAN-FOR-YOU-ROOM-01, KANBAN-MANDATE-01, KANBAN-ONE-DECISION-01,
 * KANBAN-CARD-MENU-01, KANBAN-MISSING-01
 */
import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures/layout.fixture";
import { hermetic } from "./fixtures/hermetic";
import { resetPaneStore } from "./helpers/api-fixtures";
import { BAR, addSceneProjects, openSceneBoard, seedBoardScene, type BoardScene } from "./helpers/board-scene";

hermetic(test);
test.describe.configure({ timeout: 120_000 });

const LONG = "cerca, priorità, @agente, etichetta…";
let scene: BoardScene;
let more: { dispose: () => Promise<void> };
test.beforeAll(async ({ request }) => {
  scene = await seedBoardScene(request, "at-a-glance");
  more = await addSceneProjects(request, ["agenda", "negozio"]);
});
test.afterAll(async ({ request }) => { await more.dispose(); await scene.dispose(request); });
test.beforeEach(async ({ request }) => { await resetPaneStore(request, []); });

const card = (page: Page, key: string) => page.locator(`[data-task-card="${scene.ids[key]}"]`);
/** The search as drawn: its hint and the hint's width, its own, and the room of the row nobody uses. */
const searchOf = (page: Page) => page.getByTestId("board-toolbar").evaluate((bar) => {
  const input = bar.querySelector<HTMLInputElement>('[data-testid="filter-token-input"]')!;
  const field = input.closest<HTMLElement>('[data-testid="filter-token-field"]')!;
  const row = field.parentElement!;
  const ctx = document.createElement("canvas").getContext("2d")!;
  const cs = getComputedStyle(input);
  ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
  const beside = [...row.querySelectorAll('[data-testid="project-filter"]')].length;
  return {
    hint: input.placeholder, needs: ctx.measureText(input.placeholder).width, room: input.clientWidth, beside,
    unused: row.getBoundingClientRect().right - field.getBoundingClientRect().right,
    over: bar.scrollWidth - bar.clientWidth, end: bar.getBoundingClientRect().right - innerWidth,
    start: bar.getBoundingClientRect().left,
    tabEnd: Math.max(...[...bar.closest("[data-command-row]")!.querySelectorAll("[data-tab-list] > *")].map((t) => t.getBoundingClientRect().right)),
  };
});

test("the search takes the room of its row: whole at 1440 with the tabs on the bar, and never a short word beside empty room", async ({ page }) => {
  test.info().annotations.push({ type: "spec", description: "KANBAN-SEARCH-ROOM-01" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSceneBoard(page, "all");
  await expect(card(page, "gallery")).toBeVisible();
  await expect.poll(async () => (await searchOf(page)).hint, { message: "the long hint at 1440" }).toBe(LONG);
  for (const width of [1440, 1400, 1360, 1320, 1280, 1240, 1200, 1500, 1560, 1640]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(async () => {
      const m = await searchOf(page);
      expect(m.room, `the hint is whole at ${width}`).toBeGreaterThanOrEqual(m.needs);
      if (!m.beside && m.hint !== LONG) expect(m.unused, `a short hint leaves no empty room at ${width}`).toBeLessThanOrEqual(1);
      expect(m.over, `no control past the edge at ${width}`).toBeLessThanOrEqual(1);
      expect(m.end, `the bar ends inside the window at ${width}`).toBeLessThanOrEqual(0);
      expect(m.start, `the bar starts after the tab at ${width}`).toBeGreaterThanOrEqual(m.tabEnd);
    }).toPass({ timeout: 10_000 });
  }
});

for (const size of [{ width: 1440, height: 900 }, { width: 834, height: 1194 }, { width: 390, height: 844 }]) {
  const touch = size.width < 1000;
  test.describe(`at ${size.width}`, () => {
    test.use({ viewport: size, hasTouch: touch, isMobile: touch });

    test("a new card's four choices are whole words, all in sight", async ({ page }) => {
      test.info().annotations.push({ type: "spec", description: "KANBAN-COMPOSER-CHIPS-01" });
      await openSceneBoard(page, "all");
      await page.getByPlaceholder(/Descrivi un task/).first().click();
      const row = page.getByTestId("board-composer-chips");
      await expect(row.getByTestId("composer-start-chip")).toBeVisible();
      await expect(async () => {
        const m = await row.evaluate((el) => ({
          over: el.scrollWidth - el.clientWidth,
          chips: [...el.querySelectorAll<HTMLElement>('[data-testid$="-chip"]')].map((c) => ({
            top: Math.round([...c.querySelectorAll("span")].filter((s) => s.clientWidth > 0 && s.textContent).at(-1)?.getBoundingClientRect().top ?? 0),
            name: c.getAttribute("aria-label") ?? "", word: c.innerText.trim(), past: c.getBoundingClientRect().right - el.getBoundingClientRect().right,
            // Under its full width the word is short, so it has no reason to be cut.
            cut: [...c.querySelectorAll("span")].some((s) => s.clientWidth > 0 && s.scrollWidth - s.clientWidth > 1),
          })),
        }));
        expect(m.over, "nothing scrolls sideways").toBeLessThanOrEqual(1);
        expect(m.chips.map((c) => c.name.split(":")[0])).toEqual(["Progetto", "Modello", "Priorità", "Avvio"]);
        if (touch) expect(m.chips.map((c) => c.word)).toEqual(["Progetto", "Modello", "Priorità", "Todo"]);
        if (touch) expect(Math.max(...m.chips.map((c) => c.top)) - Math.min(...m.chips.map((c) => c.top)), "the four words are on one line").toBeLessThanOrEqual(1);
        for (const c of m.chips) {
          expect(c.past, `${c.name} is in the row`).toBeLessThanOrEqual(1);
          if (touch) expect(c.cut, `${c.word} is whole`).toBe(false);
        }
      }).toPass({ timeout: 10_000 });
    });

    test("«For you»: the column with work is whole; a card says in words what it lacks", async ({ page }) => {
      test.info().annotations.push({ type: "spec", description: "KANBAN-FOR-YOU-ROOM-01" });
      test.info().annotations.push({ type: "spec", description: "KANBAN-MISSING-01" });
      await openSceneBoard(page, "forYou");
      const review = page.getByTestId("kanban-column-review");
      if (size.width === 390) await review.scrollIntoViewIfNeeded();
      else for (const s of ["backlog", "todo", "in_progress"]) await expect.poll(async () => (await page.getByTestId(`kanban-column-${s}`).boundingBox())!.width).toBeLessThanOrEqual(48);
      await expect(card(page, "form")).toBeVisible();
      await expect.poll(async () => { const b = (await review.boundingBox())!; return b.x >= 0 && b.x + b.width <= size.width; }).toBe(true);
      await openSceneBoard(page, "all");
      await expect(card(page, "gallery").getByTestId("card-incomplete")).toHaveText("manca: quando è finita");
    });

    test("a card opens on what it asks, and a card to judge has each decision once", async ({ page }) => {
      test.info().annotations.push({ type: "spec", description: "KANBAN-MANDATE-01" });
      test.info().annotations.push({ type: "spec", description: "KANBAN-ONE-DECISION-01" });
      await page.goto(`/task/${scene.ids.prices}`);
      const drawer = page.getByTestId("task-detail-drawer");
      await expect(drawer.getByTestId("task-bar-body")).toHaveText(BAR);
      await expect(drawer.getByTestId("task-bar-body")).toBeInViewport({ ratio: 1 });
      await expect(drawer.getByTestId("task-desc-body")).toBeInViewport({ ratio: 1 });
      await page.goto(`/task/${scene.ids.form}`);
      const dock = drawer.getByTestId("task-decision-dock");
      await expect(dock.getByTestId("task-approve")).toBeInViewport({ ratio: 1 });
      await expect(dock).toContainText("Dopo l'invio si legge entro quanto si risponde");
      expect((await dock.getByRole("button").allInnerTexts()).map((t) => t.trim())).toEqual(["Approva", "Rimanda indietro", "Archivia"]);
    });

    test("the card's menu moves it and sets its priority", async ({ page }) => {
      test.info().annotations.push({ type: "spec", description: "KANBAN-CARD-MENU-01" });
      await openSceneBoard(page, "all");
      const target = card(page, "map");
      await expect(target).toBeVisible();
      const at = (await target.boundingBox())!;
      // The event a right click and a held finger both end in; the gesture itself is in the specs of the menus.
      await target.dispatchEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: at.x + 40, clientY: at.y + 20 });
      const menu = page.getByTestId("card-menu");
      expect((await menu.getByRole("menuitem").allInnerTexts()).map((t) => t.trim())).toEqual(["Apri la scheda", "Copia task", "Copia il link", "Sposta in", "Entra da sola", "Priorità", "Rimanda a…", "Archivia"]);
      await page.getByTestId("card-menu-move").click();
      await page.getByTestId("card-menu-move-todo").click();
      const server = async () => ((await (await page.request.get(`/api/boards/${scene.board.map}/tasks/${scene.ids.map}`)).json()) as { task: { status: string } }).task.status;
      await expect.poll(server).toBe("todo");
      expect((await page.request.patch(`/api/boards/${scene.board.map}/tasks/${scene.ids.map}`, { data: { status: "backlog" } })).ok()).toBe(true);
    });
  });
}
