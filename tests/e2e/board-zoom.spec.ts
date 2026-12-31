/**
 * board-zoom.spec.ts: from the whole board to the single card, in one view.
 *
 * The five stops of the slider on the board of every project, and the rules that
 * hold at each one: every card has a form on the page (a card, or the square of
 * something folded), the slider never changes the layout, the stop is there after
 * a reload, a project opens in place on its real lane where cards are dragged,
 * created and archived, and it all works from the keyboard. The accessibility
 * rules are read with axe at every stop, in both themes.
 *
 * @covers KANBAN-108
 */
import { test } from "./fixtures/layout.fixture";
import { expect, type Locator, type Page } from "@playwright/test";
import { resolve } from "node:path";
import { openAddMenuItem } from "./helpers/add-menu";
import { deleteTask, resetPaneStore } from "./helpers/api-fixtures";
import { boardIdFor, ensureBoardProject } from "./helpers/board-project";
import { hermetic } from "./fixtures/hermetic";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";
import { E2E_BASE } from "./helpers/test-server";

hermetic(test);

const STAMP = Date.now().toString(36);
const GARDEN = `${canonicalTmpRoot()}/e2e-orto-${STAMP}`;
const KITCHEN = `${canonicalTmpRoot()}/e2e-cucina-${STAMP}`;
const ATTIC = `${canonicalTmpRoot()}/e2e-soffitta-${STAMP}`;
const GARDEN_ID = boardIdFor(GARDEN);
const ATTIC_ID = boardIdFor(ATTIC);
const KITCHEN_ID = boardIdFor(KITCHEN);
const LEVELS = ["projects", "versions", "title", "compact", "full"] as const;
const AXE = resolve(__dirname, "../../node_modules/axe-core/axe.min.js");

type Req = import("@playwright/test").APIRequestContext;
const made: { board: string; id: string }[] = [];

async function createTask(request: Req, board: string, text: string, status: string, blockedByTaskId?: string): Promise<string> {
  await ensureBoardProject(request, board);
  const res = await request.post(`${E2E_BASE}/api/boards/${board}/tasks`, { data: { text, status, ...(blockedByTaskId ? { blockedByTaskId } : {}) } });
  expect(res.ok(), await res.text()).toBe(true);
  const { id } = (await res.json()) as { id: string };
  made.push({ board, id });
  return id;
}

const taskOf = async (request: Req, board: string, id: string) =>
  ((await (await request.get(`${E2E_BASE}/api/boards/${board}/tasks/${id}`)).json()) as { task: { status: string; projectId: string } }).task;

const slider = (page: Page) => page.getByTestId("board-density");
const row = (page: Page) => page.getByTestId("kanban-columns-row");
const tile = (page: Page, board: string) => row(page).locator(`[data-testid="board-project-tile"][data-zoom-group="${board}"]`);

/** The cards have landed: no copy in flight, and the real ones are the ones on screen. */
async function settled(page: Page): Promise<void> {
  await expect(page.locator("[data-zoom-layer]")).toHaveCount(0);
  await expect(row(page)).not.toHaveAttribute("data-zoom-flying", "");
}

async function goTo(page: Page, level: (typeof LEVELS)[number]): Promise<void> {
  await page.getByTestId(`board-density-${level}`).click();
  await expect(slider(page)).toHaveAttribute("data-zoom", level);
  await settled(page);
}

async function openBoard(page: Page): Promise<void> {
  await page.goto("/");
  await (await openAddMenuItem(page, "new-tab-create-board")).click();
  await expect(page.getByTestId("kanban-board")).toBeVisible({ timeout: 15000 });
  await expect(slider(page)).toBeVisible();
}

/** Every card with a form on the page: a card, a square, or the place kept for a row further down. */
const forms = (page: Page) => row(page).evaluate((el) => {
  const ids = new Set<string>();
  for (const n of el.querySelectorAll<HTMLElement>("[data-task-card],[data-zoom-square],[data-zoom-slot]")) ids.add((n.dataset.taskCard ?? n.dataset.zoomSquare ?? n.dataset.zoomSlot)!);
  return [...ids].sort();
});

async function drag(page: Page, card: Locator, column: Locator): Promise<void> {
  await card.scrollIntoViewIfNeeded();
  const from = (await card.boundingBox())!, to = (await column.boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2 + 8, from.y + from.height / 2 + 8, { steps: 4 });
  await page.mouse.move(to.x + to.width / 2, to.y + 40, { steps: 14 });
  await page.mouse.up();
}

test.describe("From the whole board to the card", () => {
  test.describe.configure({ timeout: 120_000 });
  test.use({ viewport: { width: 1440, height: 900 } });
  let ids: string[] = [];
  let sowing = "";

  test.beforeAll(async ({ request }) => {
    sowing = await createTask(request, GARDEN_ID, "Seminare i pomodori in serra", "todo");
    ids = [
      sowing,
      await createTask(request, GARDEN_ID, "Riparare il tubo dell'irrigazione vicino al cancello", "backlog"),
      await createTask(request, GARDEN_ID, "Scegliere le piante da ombra", "backlog"),
      await createTask(request, GARDEN_ID, "Approvare il disegno delle aiuole", "review"),
      await createTask(request, KITCHEN_ID, "Provare la ricetta del pane", "todo"),
      await createTask(request, KITCHEN_ID, "Rifare la lista della spesa", "backlog"),
    ];
  });
  test.beforeEach(async ({ request, page }) => {
    await resetPaneStore(request, []);
    await page.addInitScript(() => {
      if (sessionStorage.getItem("zoom-spec")) return;
      sessionStorage.setItem("zoom-spec", "1");
      for (const key of Object.keys(localStorage)) if (key.startsWith("topics.board.") && key !== "topics.board.preset") localStorage.removeItem(key);
    });
  });
  test.afterAll(async ({ request }) => {
    for (const { board, id } of made) await deleteTask(request, board, id).catch(() => {});
    removeTmpDir(GARDEN);
    removeTmpDir(KITCHEN);
    removeTmpDir(ATTIC);
  });

  test("every card keeps a form at every stop, and the way back is the same", async ({ page }) => {
    await openBoard(page);
    for (const level of [...LEVELS, ...[...LEVELS].reverse()]) {
      await goTo(page, level);
      await expect.poll(() => forms(page), { message: level }).toEqual(expect.arrayContaining(ids));
    }
    // The cards «Todo» keeps folded are squares, and unfolding turns them into cards.
    await goTo(page, "title");
    const waiting = page.getByTestId("kanban-todo-waiting-toggle");
    if ((await waiting.count()) > 0 && (await waiting.getAttribute("aria-expanded")) === "false") {
      const squares = page.getByTestId("kanban-column-body-todo").locator("[data-zoom-square]");
      const folded = await squares.count();
      expect(folded).toBeGreaterThan(0);
      await waiting.click();
      await settled(page);
      await expect(page.getByTestId("kanban-todo-waiting").locator("[data-task-card]")).toHaveCount(folded);
      await expect(squares).toHaveCount(0);
      await waiting.click();
      await settled(page);
    }
  });

  test("with motion on, the flight is seen from its start, and a change of mind midway still lands every card", async ({ page }) => {
    // The suite asks for less motion, and then nothing flies: here it does.
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await openBoard(page);
    await goTo(page, "projects");
    for (const level of ["title", "projects", "versions", "projects"] as const) {
      // Where the flight's own clock is at the first frame that shows its copies.
      const first = page.evaluate(() => new Promise<number>((done) => {
        const look = () => {
          const clock = document.querySelector("[data-zoom-copy]") && document.querySelector('[data-testid="kanban-columns-row"]')!.getAnimations()[0];
          if (clock) done(Number(clock.currentTime)); else requestAnimationFrame(look);
        };
        look();
      }));
      await page.getByTestId(`board-density-${level}`).click();
      expect(await first, `${level}: part of the flight was over before it was seen`).toBeLessThan(40);
      await settled(page);
      await expect.poll(() => forms(page), { message: level }).toEqual(expect.arrayContaining(ids));
    }
    await page.getByTestId("board-density-title").click();
    await page.getByTestId("board-density-full").click();
    await page.getByTestId("board-density-projects").click();
    await settled(page);
    await expect(slider(page)).toHaveAttribute("data-zoom", "projects");
    await expect(tile(page, GARDEN_ID).locator(`[data-square="${sowing}"]`)).toBeVisible();
  });

  test("opening a project, its first cards fly too: none waits for the end to appear", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await openBoard(page);
    await goTo(page, "projects");
    // The cards of the open project whose copy does not land whole: it fades on the way, and the card shows only at the end.
    const lost = page.evaluate(() => new Promise<{ cards: number; lost: string[] }>((done) => {
      const look = () => {
        if (!document.querySelector("[data-zoom-copy]")) { requestAnimationFrame(look); return; }
        const cards = [...document.querySelectorAll<HTMLElement>("[data-open] [data-task-card]")].filter((el) => el.getBoundingClientRect().bottom < innerHeight);
        const lands = (el: HTMLElement) => {
          const copy = document.querySelector<HTMLElement>(`[data-zoom-copy="${el.dataset.taskCard}"]`);
          // Copies that move alike are moved by the layer that holds them.
          const run = copy?.getAnimations()[0] ?? copy?.parentElement?.getAnimations()[0] ?? el.getAnimations()[0];
          return Number((run?.effect as KeyframeEffect | undefined)?.getKeyframes().at(-1)?.opacity ?? 0) === 1;
        };
        done({ cards: cards.length, lost: cards.filter((el) => !lands(el)).map((el) => el.innerText.slice(0, 40)) });
      };
      look();
    }));
    await tile(page, GARDEN_ID).getByTestId("board-project-tile-head").getByRole("button").click();
    const seen = await lost;
    expect(seen.cards, "the project opened on its cards").toBeGreaterThanOrEqual(3);
    expect(seen.lost).toEqual([]);
    await settled(page);
  });

  test("the slider never changes the layout, and layout and stop are there after a reload", async ({ page }) => {
    await openBoard(page);
    for (const view of ["grid", "list"]) {
      await page.getByTestId(`board-view-${view}`).click();
      for (const level of ["projects", "versions", "title", "compact", "full", "compact", "title", "versions", "projects", "title"] as const) {
        await goTo(page, level);
        await expect(page.getByTestId(`board-view-${view}`), `${view} at ${level}`).toHaveAttribute("aria-checked", "true");
      }
      const review = page.getByTestId("kanban-column-review");
      const shape = async () => (await review.boundingBox())!.x - (await page.getByTestId("kanban-column-backlog").boundingBox())!.x;
      if (view === "grid") expect(await shape(), "columns side by side").toBeGreaterThan(200);
      else expect(Math.abs(await shape()), "columns one under the other").toBeLessThan(2);

      await page.reload();
      await expect(slider(page)).toHaveAttribute("data-zoom", "title", { timeout: 15000 });
      await expect(page.getByTestId(`board-view-${view}`)).toHaveAttribute("aria-checked", "true");
      await goTo(page, "projects");
      await page.reload();
      await expect(slider(page)).toHaveAttribute("data-zoom", "projects", { timeout: 15000 });
      await expect(tile(page, GARDEN_ID)).toBeVisible();
      await goTo(page, "full");
      await expect(page.getByTestId(`board-view-${view}`)).toHaveAttribute("aria-checked", "true");
    }
  });

  test("a project opens where it is, a card is dragged in it, and Escape goes back", async ({ page, request }) => {
    await openBoard(page);
    await goTo(page, "projects");
    const garden = tile(page, GARDEN_ID);
    const top = (await garden.getByTestId("board-project-tile-head").boundingBox())!.y;
    await garden.getByTestId("board-project-tile-head").getByRole("button").click();
    await settled(page);
    await expect(garden).toHaveAttribute("data-open", "true");
    expect(Math.abs((await garden.getByTestId("board-project-tile-head").boundingBox())!.y - top)).toBeLessThanOrEqual(2);
    await expect(tile(page, KITCHEN_ID)).toBeVisible();

    const card = garden.locator(`[data-task-card="${sowing}"]`);
    if ((await card.count()) === 0) await garden.getByTestId("kanban-todo-waiting-toggle").click();
    await settled(page);
    await expect(card).toHaveAttribute("data-density", "title");
    await drag(page, card, garden.getByTestId("kanban-column-body-backlog"));
    await expect.poll(() => taskOf(request, GARDEN_ID, sowing)).toMatchObject({ status: "backlog", projectId: GARDEN_ID });
    await expect(garden.getByTestId("kanban-column-body-backlog").locator(`[data-task-card="${sowing}"]`)).toBeVisible();

    await page.mouse.move(700, 500);
    await page.keyboard.press("Escape");
    await settled(page);
    await expect(garden).not.toHaveAttribute("data-open", "true");
    await expect(slider(page)).toHaveAttribute("data-zoom", "projects");
  });

  test("at «Titles» a card is dragged, created, opened from its square and archived; closed cards show when asked", async ({ page, request }) => {
    const moving = await createTask(request, KITCHEN_ID, "Pulire il forno prima di Capodanno", "review");
    await openBoard(page);
    await goTo(page, "title");
    const column = (id: string) => page.getByTestId(`kanban-column-body-${id}`);
    await drag(page, column("review").locator(`[data-task-card="${moving}"]`), column("backlog"));
    await expect.poll(async () => (await taskOf(request, KITCHEN_ID, moving)).status).toBe("backlog");

    // Created from the board's composer, with the board at a glance: the square is there without a reload.
    await goTo(page, "projects");
    const name = KITCHEN.split("/").at(-1)!;
    const composer = page.getByTestId("board-task-composer").locator("textarea");
    await composer.click();
    await composer.fill(`@${name} Comprare la farina di farro`);
    await composer.press("Enter");
    const square = tile(page, KITCHEN_ID).locator('[data-square][title*="farina di farro"]');
    await expect(square).toBeVisible({ timeout: 15000 });
    const created = (await square.getAttribute("data-square"))!;
    made.push({ board: KITCHEN_ID, id: created });

    // A square of a version, or of «no version», opens its card.
    await goTo(page, "versions");
    await row(page).locator(`[data-square="${created}"]`).click();
    await expect(page.getByTestId("task-detail-drawer")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("task-detail-drawer")).toHaveCount(0);

    await goTo(page, "title");
    const card = row(page).locator(`[data-task-card="${moving}"]`);
    await card.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Archivia" }).click();
    await expect(card).toHaveCount(0);
    await goTo(page, "projects");
    await expect(row(page).locator(`[data-square="${moving}"]`)).toHaveCount(0);

    const closed = await createTask(request, KITCHEN_ID, "Affilare i coltelli", "todo");
    const res = await request.patch(`${E2E_BASE}/api/boards/${KITCHEN_ID}/tasks/${closed}`, { data: { status: "done" }, headers: { "X-Topics-Action-Origin": "interface" } });
    expect(res.ok(), await res.text()).toBe(true);
    await expect(row(page).locator(`[data-square="${closed}"]`)).toHaveCount(0);
    await page.getByTestId("board-done-toggle").click();
    await expect(row(page).locator(`[data-square="${closed}"]`)).toHaveAttribute("data-tone", "done");
    await goTo(page, "title");
    await expect(page.getByTestId("kanban-column-body-done").locator(`[data-task-card="${closed}"]`)).toBeVisible();
    await page.getByTestId("board-done-toggle").click();
  });

  test("a column that shows only its folded «Waiting» gives its room away, and stays a target that does not move", async ({ page, request }) => {
    const first = await createTask(request, ATTIC_ID, "Svuotare gli scatoloni vecchi", "backlog");
    const carried = await createTask(request, ATTIC_ID, "Misurare la finestra del tetto", "backlog");
    await createTask(request, ATTIC_ID, "Dipingere le pareti", "todo", first);
    await openBoard(page);
    await goTo(page, "projects");
    const attic = tile(page, ATTIC_ID);
    await attic.getByTestId("board-project-tile-head").getByRole("button").click();
    await settled(page);
    const todo = attic.getByTestId("kanban-column-todo"), backlog = attic.getByTestId("kanban-column-backlog");
    const width = async (l: Locator) => Math.round((await l.boundingBox())!.width);
    await expect(todo).toHaveAttribute("data-slim", "true");
    const [slim, beside] = [(await todo.boundingBox())!, await width(backlog)];
    expect(slim.width).toBeLessThan(beside * 0.7);

    // Carried over it, the columns stand still; the drop lands in it.
    const card = (await attic.locator(`[data-task-card="${carried}"]`).boundingBox())!;
    await page.mouse.move(card.x + 40, card.y + card.height / 2);
    await page.mouse.down();
    await page.mouse.move(card.x + 52, card.y + card.height / 2 + 8, { steps: 4 });
    await page.mouse.move(slim.x + slim.width / 2, slim.y + 50, { steps: 14 });
    await expect(todo).toHaveAttribute("data-drop-active", "into");
    const held = (await todo.boundingBox())!;
    expect([Math.round(held.x), Math.round(held.width), await width(backlog)]).toEqual([Math.round(slim.x), Math.round(slim.width), beside]);
    await page.mouse.up();
    await expect.poll(async () => (await taskOf(request, ATTIC_ID, carried)).status).toBe("todo");

    // Unfolded, it is a column as wide as the others.
    const toggle = todo.getByTestId("kanban-todo-waiting-toggle");
    if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
    await expect(todo).not.toHaveAttribute("data-slim", "true");
    await expect.poll(() => width(todo)).toBeGreaterThan(200);
  });

  test("on a phone a row names the columns with their numbers: a tap goes to one, and it follows the scroll", async ({ page }) => {
    await openBoard(page);
    await page.setViewportSize({ width: 390, height: 844 });
    const tabs = page.getByTestId("board-column-tabs"), tab = (id: string) => page.getByTestId(`board-column-tab-${id}`);
    const inMiddle = (scope: Locator, id: string) => expect.poll(async () => {
      const b = await scope.getByTestId(`kanban-column-${id}`).boundingBox();
      return b ? Math.abs(b.x + b.width / 2 - 195) : 999;
    }, { message: `${id} is not the column on screen` }).toBeLessThan(24);
    for (const level of ["title", "full"] as const) {
      await goTo(page, level);
      for (const id of ["backlog", "todo", "in_progress", "review"]) {
        expect((await tab(id).boundingBox())!.height).toBeGreaterThanOrEqual(44);
        await expect(tab(id)).toContainText((await row(page).getByTestId(`kanban-column-count-${id}`).textContent())!);
      }
      await expect(tab("review").locator("[data-waiting]")).toHaveCount(1);
      await tab("review").click();
      await inMiddle(row(page), "review");
      await expect(tab("review")).toHaveAttribute("aria-current", "true");
      // Scrolled by hand, the mark follows.
      await row(page).evaluate((el) => { el.scrollTo({ left: 0, behavior: "instant" }); });
      await expect(tab("backlog")).toHaveAttribute("aria-current", "true");
    }
    await goTo(page, "projects");
    await expect(tabs).toHaveCount(0);
    const garden = tile(page, GARDEN_ID);
    await garden.getByTestId("board-project-tile-head").getByRole("button").click();
    await settled(page);
    await expect(tabs).toBeVisible();
    await tab("review").click();
    await inMiddle(garden, "review");
    await expect(tab("review")).toHaveAttribute("aria-current", "true");
  });

  test("the whole path works from the keyboard, and a press leaves no focus ring", async ({ page }) => {
    await openBoard(page);
    await page.getByTestId("board-density-title").click();
    await settled(page);
    expect(await slider(page).evaluate((el) => el.matches(":focus-visible")), "after a press").toBe(false);
    await page.keyboard.press("ArrowLeft");
    await expect(slider(page)).toHaveAttribute("aria-valuetext", "Versioni");
    expect(await slider(page).evaluate((el) => el.matches(":focus-visible")), "after an arrow").toBe(true);
    await page.keyboard.press("End");
    await expect(slider(page)).toHaveAttribute("aria-valuetext", "Intere");
    await page.keyboard.press("Home");
    await expect(slider(page)).toHaveAttribute("aria-valuetext", "Progetti");
    await settled(page);

    const head = tile(page, GARDEN_ID).getByTestId("board-project-tile-head").getByRole("button");
    await head.focus();
    await page.keyboard.press("Enter");
    await settled(page);
    await expect(head).toHaveAttribute("aria-expanded", "true");
    await expect(head).toBeFocused();
    await page.keyboard.press("-");
    await settled(page);
    await expect(slider(page)).toHaveAttribute("data-zoom", "versions");
    // The squares are one stop of Tab; the arrows move among them and Enter opens the card.
    const squares = tile(page, GARDEN_ID).locator("[data-square]");
    await expect(squares.first()).toHaveAccessibleName(/, (aspetta te|al lavoro|ferma)$/);
    await squares.first().focus();
    await page.keyboard.press("ArrowRight");
    await expect(squares.nth(1)).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("task-detail-drawer")).toBeVisible();
  });

  for (const theme of ["dark", "light"] as const) {
    test(`axe finds nothing at any stop, ${theme}`, async ({ page }, info) => {
      await page.emulateMedia({ colorScheme: theme });
      await openBoard(page);
      expect(await page.evaluate(() => document.documentElement.classList.contains("dark")), "the theme it says it reads").toBe(theme === "dark");
      await page.addScriptTag({ path: AXE });
      for (const level of LEVELS) {
        await goTo(page, level);
        // From «Compact» on a card is a button that holds other buttons (its session, its menu, its files), as it always
        // was on this board, and the 18 px sign that copies its id takes 24 px of presses from an `::after` axe does not
        // see (usability-audit measures it): those two rules are read only where the zoom draws something of its own.
        const own = level !== "compact" && level !== "full";
        const found = await page.evaluate(async (own) => {
          const run = (window as unknown as { axe: { run: (el: Element, o: unknown) => Promise<{ violations: { id: string; nodes: { html: string; failureSummary: string }[] }[] }> } }).axe;
          const scope = document.querySelector('[data-testid="kanban-columns-row"]')!.parentElement!;
          const { violations } = await run.run(scope, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"] }, rules: { "nested-interactive": { enabled: own }, "target-size": { enabled: own } } });
          return violations.map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => `${n.html.slice(0, 160)} (${n.failureSummary.split("\n")[1]?.trim()})`).join(" | ")}`);
        }, own);
        await info.attach(`${theme}-${level}`, { body: await page.screenshot(), contentType: "image/png" });
        expect.soft(found, `${theme}, ${level}`).toEqual([]);
      }
    });
  }
});
