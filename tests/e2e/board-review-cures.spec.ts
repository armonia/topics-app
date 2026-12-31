/**
 * The board where a person approves, and the card they open: nine things that hid the work or offered it twice.
 *
 * «For you» gives Review the room of the empty columns; a card says what it asks as soon as it opens; one button per
 * decision; the same menu in every view; on a phone every command is one tap away and nothing scrolls sideways to it.
 *
 * @covers KANBAN-FOR-YOU-ROOM-01, KANBAN-REVIEW-WHOLE-01, KANBAN-SEARCH-ROOM-01, KANBAN-MANDATE-01, KANBAN-ONE-DECISION-01, KANBAN-CARD-MENU-01,
 * KANBAN-MISSING-01, KANBAN-REPLY-CONTRAST-01, KANBAN-PHONE-SHEET-01, KANBAN-COMPOSER-CHIPS-01
 */
import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "./fixtures/layout.fixture";
import { hermetic } from "./fixtures/hermetic";
import { resetPaneStore } from "./helpers/api-fixtures";
import { BAR, addSceneProjects, openSceneBoard, seedBoardScene, type BoardScene } from "./helpers/board-scene";

hermetic(test);
test.describe.configure({ timeout: 120_000 });

let scene: BoardScene;
test.beforeAll(async ({ request }) => { scene = await seedBoardScene(request, "review-cures"); });
test.afterAll(async ({ request }) => { await scene.dispose(request); });
test.beforeEach(async ({ request }) => { await resetPaneStore(request, []); });

const card = (page: Page, key: string) => page.locator(`[data-task-card="${scene.ids[key]}"]`);
const column = (page: Page, status: string) => page.getByTestId(`kanban-column-${status}`);
const onServer = async (page: Page, key: string) => ((await (await page.request.get(`/api/boards/${scene.board[key]}/tasks/${scene.ids[key]}`)).json()) as { task: { status: string; priority: number; archived?: boolean } }).task;

/** WCAG contrast of an element's text (or its placeholder) on the ground really painted behind it. */
async function contrast(el: Locator, pseudo?: string): Promise<number> {
  return el.evaluate((node, ps) => {
    const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
    const color = (c: string) => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1); const d = ctx.getImageData(0, 0, 1, 1).data; return [d[0]!, d[1]!, d[2]!, d[3]! / 255]; };
    const over = (a: number[], b: number[]) => [0, 1, 2].map((i) => a[i]! * a[3]! + b[i]! * (1 - a[3]!)).concat(1);
    const layers: number[][] = [];
    for (let e: Element | null = node; e; e = e.parentElement) { const c = color(getComputedStyle(e).backgroundColor); layers.push(c); if (c[3]! > 0.99) break; }
    const ground = layers.reverse().reduce((b, l) => over(l, b), [255, 255, 255, 1]);
    const ink = over(color(getComputedStyle(node, ps ?? null).color), ground);
    const lum = (c: number[]) => { const [r, g, b] = c.slice(0, 3).map((v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!; };
    const [hi, lo] = [lum(ink), lum(ground)].sort((a, b) => b - a);
    return (hi! + 0.05) / (lo! + 0.05);
  }, pseudo);
}

test.describe("at 1440", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("«For you»: the empty columns fold and Review is whole; a card carried over one opens it and lands there", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "KANBAN-FOR-YOU-ROOM-01" });
    await openSceneBoard(page, "forYou");
    await expect(card(page, "form")).toBeVisible();
    const row = (await page.getByTestId("kanban-columns-row").boundingBox())!;
    const review = (await column(page, "review").boundingBox())!;
    expect(review.x + review.width, "Review ends inside the row").toBeLessThanOrEqual(row.x + row.width);
    expect(review.width).toBeGreaterThanOrEqual(560);
    for (const status of ["backlog", "todo", "in_progress"]) {
      await expect(column(page, status), `${status} is still there, with its name`).toHaveText(/0\s*(Backlog|Todo|In Progress)/i);
      expect((await column(page, status).boundingBox())!.width).toBeLessThanOrEqual(48);
    }

    const from = (await card(page, "export").boundingBox())!;
    const todo = (await column(page, "todo").boundingBox())!;
    await page.mouse.move(from.x + 200, from.y + 12);
    await page.mouse.down();
    await page.mouse.move(from.x + 180, from.y + 24, { steps: 4 });
    await page.mouse.move(todo.x + 20, todo.y + 200, { steps: 12 });
    await expect.poll(async () => (await column(page, "todo").boundingBox())!.width, { message: "the column under the card opens" }).toBeGreaterThan(200);
    // Inside the room the column has just gained: the old rectangle did not reach here.
    await page.mouse.move(todo.x + 160, todo.y + 220, { steps: 6 });
    await expect(column(page, "todo")).toHaveAttribute("data-drop-active", "into");
    await page.mouse.up();
    await expect.poll(async () => (await onServer(page, "export")).status).toBe("todo");
    expect((await page.request.patch(`/api/boards/${scene.board.export}/tasks/${scene.ids.export}`, { data: { status: "review" } })).ok()).toBe(true);
  });

  test("«All»: with four full columns and the sidebar open, Review ends inside the window with nothing scrolled", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "KANBAN-REVIEW-WHOLE-01" });
    await openSceneBoard(page, "all");
    await expect(card(page, "form")).toBeVisible();
    const measure = async () => {
      const row = page.getByTestId("kanban-columns-row");
      const box = async (status: string) => (await column(page, status).boundingBox())!;
      const [backlog, todo, working, review] = await Promise.all(["backlog", "todo", "in_progress", "review"].map(box));
      return {
        sidebar: (await row.boundingBox())!.x,
        reviewEnd: review!.x + review!.width, review: review!.width,
        narrowest: Math.min(backlog!.width, todo!.width, working!.width),
        scrolled: await row.evaluate((el) => el.scrollLeft),
      };
    };
    // The least a working column may be worth: 260 as soon as the row allows it, 232 only where four times 260 cannot fit.
    for (const [width, floor] of [[1280, 231], [1440, 260], [1728, 287]] as const) {
      await page.setViewportSize({ width, height: 900 });
      await expect.poll(async () => (await measure()).reviewEnd, { message: `Review ends inside the window at ${width}` }).toBeLessThanOrEqual(width);
      const at = await measure();
      test.info().annotations.push({ type: "measure", description: `${width}: ${JSON.stringify(at)}` });
      expect(at.sidebar, "the sidebar is open").toBeGreaterThan(200);
      expect(at.scrolled, "nobody scrolled to it").toBe(0);
      expect(at.narrowest, `a working column can still be read at ${width}`).toBeGreaterThanOrEqual(floor);
      expect(at.review, `Review is the widest at ${width}`).toBeGreaterThan(at.narrowest);
    }
    // Narrower than that the four cannot fit: the row scrolls, and the columns have their usual width back.
    await page.setViewportSize({ width: 1180, height: 900 });
    await expect.poll(async () => (await measure()).narrowest).toBeGreaterThanOrEqual(287);
    expect((await measure()).reviewEnd).toBeGreaterThan(1180);
  });

  test("the search shows its whole hint, and the row still fits the board", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "KANBAN-SEARCH-ROOM-01" });
    await openSceneBoard(page, "all");
    const input = page.getByTestId("filter-token-input");
    const { room, hint } = await input.evaluate((el: HTMLInputElement) => {
      const ctx = document.createElement("canvas").getContext("2d")!;
      const cs = getComputedStyle(el);
      ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
      return { room: el.clientWidth, hint: ctx.measureText(el.placeholder).width };
    });
    expect(room, "the hint is not cut").toBeGreaterThanOrEqual(hint);
    const over = await page.getByTestId("board-toolbar").evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(over, "no control past the edge").toBeLessThanOrEqual(1);
    // The field grows first: on a narrower board it must stop before it pushes the project filter over the views.
    for (const width of [1440, 1200, 1024, 834]) {
      await page.setViewportSize({ width, height: 900 });
      await expect.poll(async () => {
        // Every control clears the next one, whichever of them this width keeps on the bar.
        return page.getByTestId("board-toolbar").evaluate((el) => {
          const on = Array.from(el.children).map((c) => c.getBoundingClientRect()).filter((r) => r.width > 0);
          return Math.min(innerWidth - on.at(-1)!.right, ...on.slice(1).map((r, i) => r.left - on[i]!.right));
        });
      }, { message: `no control over the next one or past the edge at ${width}` }).toBeGreaterThanOrEqual(0);
    }
  });

  test("with more projects the search still comes first: they open only in the room it leaves", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "KANBAN-SEARCH-ROOM-01" });
    // «agenda» sorts before the scene's own projects and is short: it is the one that finds room at 1440.
    const more = await addSceneProjects(request, ["agenda", "blog", "corsi", "negozio", "turni"]);
    try {
      // Tabs at the side: five more projects are five tabs, and a strip of them leaves the board one button.
      await openSceneBoard(page, "all", { "app-settings": JSON.stringify({ tabsPosition: "side" }) });
      const chips = page.locator('[data-testid^="project-filter-chip-"]');
      await expect(chips, "the scene's three and these five").toHaveCount(8);
      const measure = () => page.getByTestId("board-toolbar").evaluate((bar) => {
        const el = bar.querySelector<HTMLInputElement>('[data-testid="filter-token-input"]')!;
        const box = (id: string) => bar.querySelector(`[data-testid="${id}"]`)?.getBoundingClientRect();
        const [views, chip] = [box("board-view-selector"), box("filter-project-chip")];
        const ctx = document.createElement("canvas").getContext("2d")!;
        const cs = getComputedStyle(el);
        ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
        return {
          bar: bar.clientWidth, over: bar.scrollWidth - bar.clientWidth,
          room: el.clientWidth, hint: ctx.measureText(el.placeholder).width,
          open: [...bar.querySelectorAll('[data-testid^="project-filter-chip-"]')].filter((c) => getComputedStyle(c).visibility !== "hidden").length,
          clear: views && chip ? views.left - chip.right : 0,
        };
      });
      const seen: Record<number, Awaited<ReturnType<typeof measure>>> = {};
      for (const width of [1440, 1200, 1024, 834]) {
        await page.setViewportSize({ width, height: 900 });
        // The chips are counted by a ResizeObserver, one frame after the row has moved.
        await expect(async () => {
          const m = seen[width] = await measure();
          expect(m.clear, `the project filter clears the views at ${width}`).toBeGreaterThanOrEqual(0);
          if (m.open > 0) expect(m.room, `a project is open at ${width}, so the hint is whole`).toBeGreaterThanOrEqual(m.hint);
          expect(m.over, `no control past the edge at ${width}`).toBeLessThanOrEqual(1);
          if (width === 1440) {
            expect(m.room, "the hint is not cut").toBeGreaterThanOrEqual(m.hint);
            expect(m.open, "the room left over still opens a project").toBeGreaterThanOrEqual(1);
          }
        }, `the bar at ${width}`).toPass({ timeout: 10_000 });
      }
      console.log(`search-room ${JSON.stringify(seen)}`);
    } finally {
      await more.dispose();
    }
  });

  test("a card says what it asks as it opens: «Done when» and the description, whole on demand", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "KANBAN-MANDATE-01" });
    await page.goto(`/task/${scene.ids.prices}`);
    const drawer = page.getByTestId("task-detail-drawer");
    await expect(drawer.getByTestId("task-bar-body")).toHaveText(BAR);
    await expect(drawer.getByTestId("task-bar-body")).toBeInViewport({ ratio: 1 });
    const text = drawer.getByTestId("task-desc-body");
    await expect(text).toBeInViewport({ ratio: 1 });
    await expect(drawer.getByTestId("task-brief-scroll"), "nothing was opened").toHaveCount(0);
    // A long one starts short, and says how much there is.
    const more = drawer.getByTestId("task-desc-more");
    await expect(more).toContainText(/\d+ (caratteri|characters)/);
    await more.click();
    await expect(drawer.getByText("Restano fuori lo sconto annuale", { exact: false })).toBeInViewport();
    await more.click();
    // «More» holds the settings, and does not say the same thing again.
    await drawer.getByTestId("task-details-toggle").click();
    await expect(drawer.getByTestId("task-brief-scroll").getByTestId("task-bar-body")).toHaveCount(0);
    await expect(drawer.getByTestId("task-desc-body")).toHaveCount(1);
  });

  test("a card to judge: one button per decision, and the note goes with «Send back»", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "KANBAN-ONE-DECISION-01" });
    await page.goto(`/task/${scene.ids.form}`);
    const drawer = page.getByTestId("task-detail-drawer");
    await expect(drawer.getByTestId("task-approve")).toBeVisible();
    await expect(drawer.getByRole("button", { name: /^(Rimanda|Send back|Send it)/ })).toHaveCount(1);
    await expect(drawer.getByRole("button", { name: /^(Archivia|Archive|Chiudi senza fare|Close without doing)$/ })).toHaveCount(1);
    await drawer.locator("textarea").last().fill("Scrivi «entro due giorni»");
    const sent = page.waitForRequest((r) => r.method() === "POST" && /\/(review|comments)$/.test(new URL(r.url()).pathname));
    await drawer.getByTestId("task-send-back").click();
    expect((await sent).postData()).toContain("entro due giorni");
  });

  for (const view of ["grid", "table"] as const) {
    test(`the card's menu moves it and changes its priority (${view})`, async ({ page }) => {
      test.info().annotations.push({ type: "spec", description: "KANBAN-CARD-MENU-01" });
      await openSceneBoard(page, "all", { "topics.board.layout": view, "topics.board.layout:all": view });
      const target = view === "grid" ? card(page, "map") : page.locator(`[data-testid="board-table-row"][data-task-id="${scene.ids.map}"]`);
      const menu = page.getByTestId("card-menu");
      const openMenu = async () => { await target.click({ button: "right", position: { x: 40, y: 8 } }); await expect(menu).toBeVisible(); };
      await openMenu();
      // One list, whatever the view: this is the whole of it for a card nobody works.
      const rows = (await menu.getByRole("menuitem").allInnerTexts()).map((t) => t.trim());
      expect(rows).toEqual(["Apri la scheda", "Copia task", "Copia il link", "Sposta in", "Priorità", "Rimanda a…", "Archivia"]);
      await page.getByTestId("card-menu-priority").click();
      await page.getByTestId("card-menu-priority-4").click();
      await expect.poll(async () => (await onServer(page, "map")).priority).toBe(4);
      await expect(page.getByTestId("task-detail-drawer"), "a row of the menu is not a click on the card").toHaveCount(0);
      await openMenu();
      await page.getByTestId("card-menu-move").click();
      await page.getByTestId("card-menu-move-todo").click();
      await expect.poll(async () => (await onServer(page, "map")).status).toBe("todo");
      expect((await page.request.patch(`/api/boards/${scene.board.map}/tasks/${scene.ids.map}`, { data: { status: "backlog", priority: 2 } })).ok()).toBe(true);
    });
  }

  test("a card an agent opened says in grey what it lacks", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "KANBAN-MISSING-01" });
    await openSceneBoard(page, "all");
    const chip = card(page, "gallery").getByTestId("card-incomplete");
    await expect(chip).toHaveText("manca: quando è finita");
    const [r, g, b] = (await chip.evaluate((el) => {
      const ctx = document.createElement("canvas").getContext("2d")!;
      ctx.fillStyle = getComputedStyle(el).color; ctx.fillRect(0, 0, 1, 1);
      return [...ctx.getImageData(0, 0, 1, 1).data];
    })) as [number, number, number];
    expect(Math.max(r, g, b) - Math.min(r, g, b), "no alarm colour").toBeLessThan(24);
    await expect(card(page, "prices").getByTestId("card-incomplete"), "a card that says it has no chip").toHaveCount(0);
  });

  for (const theme of ["light", "dark"] as const) {
    test(`the card's reply field reads in the ${theme} theme`, async ({ page }) => {
      test.info().annotations.push({ type: "spec", description: "KANBAN-REPLY-CONTRAST-01" });
      // The app follows the system: a bare word in its storage is not a theme, and measured the light one twice.
      await page.emulateMedia({ colorScheme: theme });
      await openSceneBoard(page, "forYou");
      await expect(page.locator("html")).toHaveClass(theme === "dark" ? /\bdark\b/ : /^(?!.*\bdark\b)/);
      await card(page, "form").getByTestId("review-correct").click();
      const field = card(page, "form").getByTestId("review-reply-field");
      await expect(field).toBeVisible();
      expect(await contrast(field, "::placeholder")).toBeGreaterThanOrEqual(4.5);
    });
  }
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("one button on the bar and the search in its row; the sheet holds the rest, and more cards fit", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "KANBAN-PHONE-SHEET-01" });
    await openSceneBoard(page, "all");
    await expect(card(page, "gallery")).toBeVisible();
    const search = (await page.getByTestId("board-phone-search").getByTestId("filter-token-field").boundingBox())!;
    expect(search.width, "the search is a row").toBeGreaterThanOrEqual(390 * 0.75);
    expect(search.height).toBeGreaterThanOrEqual(44);
    const bar = page.getByTestId("board-toolbar");
    expect(await bar.evaluate((el) => el.scrollWidth - el.clientWidth), "the bar does not scroll sideways").toBeLessThanOrEqual(1);
    expect((await card(page, "gallery").boundingBox())!.y, "over the first card there is the bar, the search, the zoom's row (50 px) and the columns' names (44 px), nothing else").toBeLessThan(160 + 50 + 44);
    // The zoom is always in sight, not in the sheet: every stop is a finger's target with its name.
    for (const level of ["title", "compact", "full"]) expect((await page.getByTestId(`board-density-${level}`).boundingBox())!.height, level).toBeGreaterThanOrEqual(44);

    await page.getByTestId("board-filters-open").click();
    const sheet = page.getByTestId("board-filters-sheet");
    await expect(sheet).toBeVisible();
    for (const id of ["board-preset-mine", "board-view-selector", "board-group-by", "board-done-toggle", "delivery-badge", "filter-project-chip"]) await expect(sheet.getByTestId(id)).toBeVisible();
    expect(await sheet.evaluate((el) => el.scrollWidth - el.clientWidth), "nothing in the sheet runs past the edge").toBeLessThanOrEqual(1);
    for (const b of await sheet.getByRole("button").all()) {
      if (!(await b.isVisible())) continue;
      const box = (await b.boundingBox())!;
      expect(box.x + box.width, await b.innerText()).toBeLessThanOrEqual(390);
      expect(box.height, `a finger's target: ${await b.innerText()}`).toBeGreaterThanOrEqual(44);
    }
    await sheet.getByTestId("board-hide-in-progress").click();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("board-filters-count"), "the button says a filter is on").toHaveText("1");
  });

  test("a new card's four choices have a word and a name, and no two share a glyph", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "KANBAN-COMPOSER-CHIPS-01" });
    await openSceneBoard(page, "all");
    await page.getByPlaceholder(/Descrivi un task/).first().click();
    const chips = page.getByTestId("board-composer-chips");
    const names: [string, RegExp][] = [["composer-project-chip", /^Progetto: /], ["composer-model-chip", /^Modello: /], ["composer-priority-chip", /^Priorità: /], ["composer-start-chip", /^Avvio: /]];
    const glyphs: string[] = [];
    for (const [id, name] of names) {
      const chip = chips.getByTestId(id);
      await expect(chip).toHaveAttribute("aria-label", name);
      const word = chip.locator("span").filter({ visible: true }).last();
      expect((await word.innerText()).trim().length, `${id} has a word`).toBeGreaterThan(2);
      expect(await word.evaluate((el) => el.scrollWidth - el.clientWidth), `${id}: «${await word.innerText()}» is whole`).toBeLessThanOrEqual(1);
      glyphs.push(await chip.evaluate((el) => (el.querySelector("svg") ?? el.querySelector("span"))!.outerHTML));
    }
    expect(new Set(glyphs).size).toBe(4);
    expect(await chips.evaluate((el) => el.scrollWidth - el.clientWidth), "the four fit in the row").toBeLessThanOrEqual(1);
  });
});
