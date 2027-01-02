/**
 * board-search-hint.spec.ts - what gives way in a full bar: the search's long hint, never the first project filter.
 *
 * At 1440 with «Delivery» lit and two projects there is no room for both in a wide font: the filter lost its place to a hint. The hint is a
 * help and has a short form; the filter is a command with its number.
 *
 * @covers KANBAN-SEARCH-ROOM-01, KANBAN-DELIVERY-READS-01
 */
import { expect, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { test } from "./fixtures/layout.fixture";
import { hermetic } from "./fixtures/hermetic";
import { deleteTask, resetPaneStore } from "./helpers/api-fixtures";
import { addSceneProjects, openSceneBoard } from "./helpers/board-scene";
import { AA_TESTO, paintedContrast } from "./helpers/contrast";
import { apiCreateTask, stubProbes, unlandedTitles } from "./helpers/board-topbar";

hermetic(test);
test.describe.configure({ timeout: 120_000 });

const SHOTS = "test-results/board-search-hint";
let projects: Awaited<ReturnType<typeof addSceneProjects>>;
const cards: string[] = [];

test.beforeAll(async ({ request }) => {
  mkdirSync(SHOTS, { recursive: true });
  projects = await addSceneProjects(request, ["alfa", "beta"]);
  const alfa = projects.boards.alfa!;
  for (const [text, status] of [["Da guardare", "review"], ["In corso", "in_progress"], ...unlandedTitles.map((t) => [t, "done"])]) {
    cards.push(await apiCreateTask(request, alfa, text!, status!));
  }
});
test.afterAll(async ({ request }) => {
  for (const card of cards) { const [board, id] = card.split(":"); await deleteTask(request, board!, id!); }
  await projects.dispose();
});
test.beforeEach(async ({ page, request }) => {
  await resetPaneStore(request, []);
  await stubProbes(page, { running: 1 });
  // What each frame showed, read after it was painted: the hint, and by how many pixels it was cut.
  await page.addInitScript(() => {
    const frames: { hint: string; cut: number }[] = [];
    (window as unknown as { __hints: typeof frames }).__hints = frames;
    const ctx = document.createElement("canvas").getContext("2d")!;
    const painted = new MessageChannel();
    painted.port1.onmessage = () => {
      const el = document.querySelector<HTMLInputElement>('[data-testid="filter-token-input"]');
      if (el) {
        const cs = getComputedStyle(el);
        ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
        frames.push({ hint: el.placeholder, cut: Math.max(0, ctx.measureText(el.placeholder).width - el.clientWidth) });
      }
      requestAnimationFrame(() => painted.port2.postMessage(0));
    };
    requestAnimationFrame(() => painted.port2.postMessage(0));
  });
});

/** The name alone on the bar, the app as it comes: a strip of tabs takes its own room from the commands. */
const TABS_AT_THE_SIDE = { "app-settings": JSON.stringify({ tabsPosition: "side" }) };
const LONG = "cerca, priorità, @agente, etichetta…";
const SHORT = "cerca…";

/** The frames since the last call: how many, the worst cut, and the hints in the order they came. */
const frames = (page: Page) => page.evaluate(() => {
  const all = (window as unknown as { __hints: { hint: string; cut: number }[] }).__hints.splice(0);
  return { count: all.length, cut: Math.max(0, ...all.map((f) => f.cut)), hints: all.map((f) => f.hint).filter((h, i, a) => h !== a[i - 1]) };
});
const bar = (page: Page) => page.getByTestId("board-toolbar").evaluate((el) => {
  const input = el.querySelector<HTMLInputElement>('[data-testid="filter-token-input"]')!;
  return {
    hint: input.placeholder, field: input.clientWidth, over: el.scrollWidth - el.clientWidth,
    filters: [...el.querySelectorAll('[data-testid^="project-filter-chip-"]')].filter((c) => getComputedStyle(c).visibility !== "hidden").length,
  };
});

test("at 1440 with «Consegna» lit the first project keeps its place and its numbers, and the hint is whole", async ({ page }) => {
  test.info().annotations.push({ type: "spec", description: "KANBAN-SEARCH-ROOM-01" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSceneBoard(page, "all", TABS_AT_THE_SIDE);
  await expect(page.getByTestId("delivery-badge")).toContainText("2");
  await expect(page.locator("[data-task-card]").first()).toBeVisible();
  const opened = await frames(page);
  const m = await bar(page);
  console.log(`search-hint 1440 ${JSON.stringify({ ...m, opened })}`);
  await page.screenshot({ path: `${SHOTS}/1440.png`, animations: "disabled" });
  const first = page.getByTestId(`project-filter-chip-${projects.boards.alfa}`);
  await expect(first).toBeVisible();
  await expect(first.getByTestId("project-task-counts")).toHaveText("111");
  expect([LONG, SHORT]).toContain(m.hint);
  expect(m.over).toBeLessThanOrEqual(1);
  expect(opened.cut, "no frame showed a cut hint, the first included").toBe(0);
  expect(opened.hints.length, `one hint from the first frame: ${opened.hints.join(" > ")}`).toBe(1);
  await expect(page.getByTestId("filter-token-input")).toHaveAccessibleName("Cerca nei task");

  // With words in it the field grows, and the first project is still there.
  await page.getByTestId("filter-token-input").fill("alfa");
  await expect(first).toBeVisible();
});

test("resizing goes from one hint to the other once, with no cut frame, and the first project outlives the long hint", async ({ page }) => {
  test.info().annotations.push({ type: "spec", description: "KANBAN-SEARCH-ROOM-01" });
  // From 1536 up the views carry their names, and take back the room a wider window gives: hence this far.
  await page.setViewportSize({ width: 2000, height: 900 });
  await openSceneBoard(page, "all", TABS_AT_THE_SIDE);
  await expect(page.getByTestId("delivery-badge")).toContainText("2");
  expect(await bar(page), "wide enough for the hint and both projects").toMatchObject({ hint: LONG, filters: 2 });
  await frames(page);
  const seen: string[] = [];
  const settled = [LONG];
  let shortWithFilter = false;
  for (let width = 1980; width >= 1290; width -= 20) {
    await page.setViewportSize({ width, height: 900 });
    // Two painted frames at this width: what the person sees while dragging the window's edge.
    await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 0)))));
    const m = await bar(page);
    seen.push(`${width}:${m.hint === LONG ? "long" : "short"}+${m.filters}`);
    if (m.hint !== settled.at(-1)) settled.push(m.hint);
    if (m.hint === SHORT && m.filters > 0) shortWithFilter = true;
  }
  const swept = await frames(page);
  console.log(`search-hint sweep ${JSON.stringify({ seen, swept })}`);
  expect(swept.cut, "no frame showed a cut hint").toBe(0);
  expect(shortWithFilter, "there is a width where the short hint makes the room for the filter").toBe(true);
  expect(swept.hints, "the hint changes only where the width asks for it, never for a frame in between").toEqual(settled);
});

for (const lit of [true, false]) {
  test(`from 1200 to 1760 a project filter is always in the row, with «Consegna» ${lit ? "lit" : "at rest"}, and no word is cut`, async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "KANBAN-SEARCH-ROOM-01" });
    // At rest: the closed cards answer as the server has them, with no debt.
    if (!lit) await page.route((url) => url.pathname === "/api/all-boards/tasks", (route) => route.continue());
    await page.setViewportSize({ width: 1200, height: 900 });
    await openSceneBoard(page, "all", TABS_AT_THE_SIDE);
    await expect(page.locator("[data-task-card]").first()).toBeVisible();
    const seen: Record<string, unknown>[] = [];
    for (let width = 1200; width <= 1760; width += 10) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 0)))));
      const m = await bar(page);
      const words = await page.getByTestId("board-toolbar").evaluate((el) => {
        const drawn = [...el.querySelectorAll<HTMLElement>("button, button span")].filter((n) => n.clientWidth > 0 && getComputedStyle(n).visibility !== "hidden");
        const name = el.querySelector<HTMLElement>('[data-testid="board-view-grid"] span')!;
        const conductor = el.querySelector<HTMLElement>('[data-testid="board-open-orchestrator"] span');
        return {
          row: !!el.querySelector('[data-testid="filter-project-chip"]'),
          cut: drawn.filter((n) => n.scrollWidth - n.clientWidth > 1).map((n) => n.textContent),
          views: name.offsetWidth > 0, conductor: !!conductor && conductor.offsetWidth > 0,
        };
      });
      seen.push({ width, ...m, ...words });
    }
    console.log(`bar-sweep ${lit ? "lit" : "rest"} ${JSON.stringify(seen.map((s) => `${s.width}:${s.row ? "row" : "folded"} f${s.filters} ${s.hint === LONG ? "long" : "short"}${s.views ? " views" : ""}${s.conductor ? " orch" : ""}${s.over ? ` over${s.over}` : ""}`))}`);
    const badge = page.getByTestId("delivery-badge");
    if (lit) await expect(page.getByTestId("delivery-unlanded-count")).toHaveText("2");
    else await expect(badge).toHaveText("Consegna");
    expect(seen.filter((s) => s.row).length, "most of these widths have the projects on the bar").toBeGreaterThan(25);
    expect(seen.filter((s) => s.row && !s.filters).map((s) => s.width), "widths with the projects on the bar and no filter of theirs").toEqual([]);
    expect(seen.filter((s) => (s.cut as string[]).length).map((s) => [s.width, s.cut]), "words cut").toEqual([]);
    expect(seen.filter((s) => (s.over as number) > 1).map((s) => s.width), "widths where the bar runs past the edge").toEqual([]);
    expect((await frames(page)).cut, "no frame showed a cut hint").toBe(0);
    await page.setViewportSize({ width: 2200, height: 900 });
    await expect.poll(() => bar(page), { message: "wide enough for the long hint and a filter" }).toMatchObject({ hint: LONG });
    await expect(page.getByTestId("board-view-grid").locator("span"), "and for the views' names").toBeVisible();
    await expect(page.getByTestId("board-open-orchestrator").locator("span")).toBeVisible();
  });
}

for (const theme of ["light", "dark"] as const) {
  test(`«Consegna» says how many with a number that reads, and that it opens a list, in ${theme}`, async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "KANBAN-DELIVERY-READS-01" });
    await page.addInitScript((t) => { localStorage.setItem("theme", t); }, theme);
    await page.emulateMedia({ colorScheme: theme });
    await page.setViewportSize({ width: 1440, height: 900 });
    await openSceneBoard(page, "all", TABS_AT_THE_SIDE);
    const count = page.getByTestId("delivery-unlanded-count");
    await expect(count).toHaveText("2");
    const ratio = await paintedContrast(count);
    console.log(`delivery-count ${theme} ${ratio.toFixed(2)}`);
    expect(ratio, "contrast of the number").toBeGreaterThanOrEqual(AA_TESTO);
    const badge = page.getByTestId("delivery-badge");
    await expect(badge).toHaveAttribute("aria-expanded", "false");
    await badge.click();
    await expect(badge).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByTestId("unlanded-item")).toHaveCount(2);
  });
}
