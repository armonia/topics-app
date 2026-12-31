/**
 * THE STATE STANDS BY THE NAME, THE NUMBERS ON ONE LINE, THE SUMS ON THE PARENTS.
 *
 * On every kind of row the sign of its state is one step after the last letter;
 * pills and times end on one vertical at any depth; a chat, a project and a
 * folder that hold others say the sum of what is under them, folded and open;
 * and the pointer moves nothing.
 *
 * @covers LAYOUT-46, LAYOUT-47, TOPIC-FOLDER-03
 */
import { expect, test, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { attentionUpdated } from "./helpers/attention";
import { AA_TESTO, paintedContrast } from "./helpers/contrast";
import { dropRowScene, KIDS, openRowScene, PHOTOS, RECIPES, ROWS, seedRowScene, SHOP, STUDIO, type RowScene } from "./helpers/row-scene";
import { E2E_BASE } from "./helpers/test-server";

hermetic(test);
test.describe.configure({ timeout: 180_000 });

const FOLDER = "Clienti";
let scene: RowScene;
let folder = "";
test.beforeAll(async ({ request }) => {
  scene = await seedRowScene(request);
  const res = await request.post(`${E2E_BASE}/api/sidebar-folders`, { data: { name: FOLDER, items: [SHOP, RECIPES].map((p) => `project:${scene.path(p)}`) } });
  expect(res.status(), await res.text()).toBe(201);
  folder = ((await res.json()) as { folderId: string }).folderId;
});
test.afterAll(async ({ request }) => {
  if (folder) await request.delete(`${E2E_BASE}/api/sidebar-folders/${folder}`).catch(() => {});
  if (scene) await dropRowScene(request, scene);
});

const STEP = 6;
/** Two pages in the window of a chat, one in that of a chat under another. */
const PAGES: Record<string, number> = { [ROWS.both]: 2, [KIDS[0]]: 1 };

async function openScene(page: Page, request: Parameters<typeof openRowScene>[1], width: number): Promise<void> {
  await page.route(/\/api\/ui-state\?prefix=topic-browser/, (route) => route.fulfill({ json: {
    data: Object.fromEntries(Object.entries(PAGES).map(([name, n]) => [`topic-browser:${scene.ids[name]}`, {
      tabs: Array.from({ length: n }, (_, i) => ({ contextId: `${scene.ids[name]}-${i}`, url: `https://example.com/${i}`, title: `Pagina ${i + 1}` })),
    }])),
  } }));
  // A terminal too has something to read.
  await openRowScene(page, request, scene, { width, states: [attentionUpdated(`terminal:${scene.terminal}`, { state: "finished", unread: 1 })] });
  for (const name of [ROWS.family, ROWS.both]) {
    const arrow = page.getByRole("treeitem", { name, exact: true }).getByTestId("subagents-accordion");
    await expect(arrow).toBeVisible({ timeout: 20_000 });
    if ((await arrow.getAttribute("aria-expanded")) !== "true") await arrow.click();
  }
  await expect(page.getByTestId("topic-card-row")).toHaveCount(4);
  await page.mouse.move(1000, 800);
  await expect(page.getByTestId(`project-board-${SHOP}`)).toHaveCount(1);
  await expect(page.locator(".row-card").filter({ has: page.locator('[data-row-name="terminal"]') }).locator(".state-sign")).toHaveCount(1);
}

/** Every row drawn: its sign from its name, the ends of its pills and of its time, its numbers. */
const rows = (page: Page) => page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[aria-label="Topics sidebar"] .row-card')].flatMap((row) => {
  const name = row.querySelector<HTMLElement>("[data-row-name]");
  if (!name || row.classList.contains("nav-tile") || row.getBoundingClientRect().height < 10) return [];
  const words = document.createRange();
  words.selectNodeContents(name);
  const box = name.getBoundingClientRect();
  const signs = [...row.querySelectorAll<HTMLElement>(".state-sign")].filter((s) => s.getBoundingClientRect().top < row.getBoundingClientRect().bottom - 4);
  const pills = [...row.querySelectorAll<HTMLElement>(".row-count")];
  const seen = pills.filter((p) => p.getBoundingClientRect().width > 5);
  const end = row.querySelector<HTMLElement>(":scope > .row-end");
  const time = row.querySelector<HTMLElement>(".row-end-time");
  const timed = !!end && !!time?.textContent && time.getClientRects().length > 0 && time.getBoundingClientRect().top < end.getBoundingClientRect().bottom - 2;
  const count = (id: string) => Number(pills.find((p) => p.dataset.testid === id || p.dataset.testid?.startsWith(id))?.dataset.total ?? 0);
  const line = row.querySelector<HTMLElement>(".row-line")?.getBoundingClientRect();
  const at = signs.find((s) => s.dataset.state === "working");
  return [{
    name: name.textContent!, kind: name.dataset.rowName!, height: row.getBoundingClientRect().height,
    cut: name.scrollWidth > name.clientWidth + 1,
    gap: signs[0] ? signs[0].getBoundingClientRect().left - Math.min(words.getBoundingClientRect().right, box.right) : null,
    signInside: !signs[0] || signs[0].getBoundingClientRect().right <= row.getBoundingClientRect().right,
    states: signs.map((s) => s.dataset.state),
    pillsEnd: seen.length ? Math.max(...seen.map((p) => p.getBoundingClientRect().right)) : null,
    timeEnd: timed ? time!.getBoundingClientRect().right : null,
    order: seen.map((p) => p.dataset.testid!.replace(/^(topic|project|folder)-/, "").replace(/-chip$/, "").replace(/^board.*/, "cards")),
    line: line ? { from: line.left - box.left, to: line.right } : null, colour: end?.dataset.fill ?? null,
    working: at ? Number(at.dataset.count ?? 1) : 0,
    cards: count("topic-cards-chip") || count("project-board-") || count("folder-board"),
    agents: count("subagents-chip") || count("project-subagents") || count("folder-subagents"),
    pages: count("topic-pages-chip") || count("project-pages") || count("folder-pages"),
  }];
}));
type Row = Awaited<ReturnType<typeof rows>>[number];

for (const view of [
  { name: "the column at 256", width: 1440, height: 1100, column: 256, touch: false },
  { name: "the column at 288", width: 1440, height: 1100, column: 288, touch: false },
  { name: "a tablet at 834", width: 834, height: 1194, column: 256, touch: true },
  { name: "the phone at 390", width: 390, height: 1100, column: 256, touch: true },
]) {
  test(`one step from the name, one line at the right (${view.name})`, async ({ browser, request }) => {
    const context = await browser.newContext({ viewport: { width: view.width, height: view.height }, hasTouch: view.touch, isMobile: view.touch });
    const page = await context.newPage();
    try {
      await openScene(page, request, view.column);
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        const all = await rows(page);
        const signed = all.filter((r) => r.gap !== null);
        for (const r of signed) {
          expect(Math.abs(r.gap! - STEP), `«${r.name}» (${r.kind}): ${r.gap} from its name to its sign`).toBeLessThanOrEqual(0.6);
          expect(r.signInside, `«${r.name}»: its sign left the row`).toBe(true);
        }
        expect([...new Set(signed.map((r) => r.kind))].sort(), "every kind of row that can have a state").toEqual(["chat", "folder", "nested", "project", "terminal"]);
        if (view.column === 256 && !view.touch) expect(signed.some((r) => r.cut), "a cut name with its sign").toBe(true);

        const ends = all.flatMap((r) => [r.pillsEnd, r.timeEnd]).filter((e) => e !== null);
        expect(ends.length).toBeGreaterThan(8);
        expect(Math.max(...ends) - Math.min(...ends), JSON.stringify(all.map((r) => [r.name, r.pillsEnd, r.timeEnd]))).toBeLessThanOrEqual(0.5);
        expect(all.filter((r) => r.pillsEnd !== null && r.timeEnd !== null).map((r) => r.name), "a time after the pills").toEqual([]);
        // The line of the work: on every row of its own at work, from its name to that vertical; never on a colour, never on a quiet one.
        for (const r of all.filter((o) => ["chat", "nested", "terminal", "channel"].includes(o.kind))) {
          expect(!!r.line, `«${r.name}» (${r.states}, ${r.colour})`).toBe(r.states[0] === "working" && !r.colour);
          if (r.line) expect(Math.max(Math.abs(r.line.from), Math.abs(r.line.to - Math.max(...ends))), `«${r.name}»: ${JSON.stringify(r.line)}`).toBeLessThanOrEqual(0.5);
        }
        expect(all.filter((r) => r.line).length).toBeGreaterThan(1);
        // One place for each icon: the cards last, then the pages, then the agents.
        for (const r of all) expect(r.order, `«${r.name}»`).toEqual([...r.order].sort((a, b) => ["questions", "subagents", "pages", "cards"].indexOf(a) - ["questions", "subagents", "pages", "cards"].indexOf(b)));
        // The quiet pills of what is open are still read.
        const quiet = page.locator('.row-counts[data-quiet] .row-count:not([data-fold])');
        expect(await quiet.count()).toBeGreaterThan(1);
        for (const pill of await quiet.all()) expect(await paintedContrast(pill.locator("[data-count]")), `${colorScheme}: a quiet number`).toBeGreaterThanOrEqual(AA_TESTO);
      }
      await page.screenshot({ path: test.info().outputPath(`state-by-name-${view.column}-${view.width}.png`) });
    } finally { await context.close(); }
  });
}

const sum = (list: Row[]) => ({
  working: list.reduce((n, r) => n + r.working, 0), agents: list.reduce((n, r) => n + r.agents, 0),
  cards: list.reduce((n, r) => n + r.cards, 0), pages: list.reduce((n, r) => n + r.pages, 0),
});
const own = ({ working, agents, cards, pages }: Row) => ({ working, agents, cards, pages });

test("a parent is the sum of its rows, folded and open", async ({ browser, request }) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
  const page = await context.newPage();
  try {
    await openScene(page, request, 380);
    const find = (all: Row[], name: string) => all.find((r) => r.name === name)!;
    await expect.poll(async () => own(find(await rows(page), SHOP)).pages, { timeout: 20_000 }).toBe(4);
    const all = await rows(page);
    // Known numbers: three cards on the family and one in review, three nested chats, three pages in windows and one tab.
    const shop = { working: 3, agents: 3, cards: 4, pages: 4 };
    expect(own(find(all, SHOP)), "the project, open").toEqual(shop);
    // The mother: herself and the one of her three that works, her cards, the page of that one.
    expect(own(find(all, ROWS.family))).toEqual({ working: 2, agents: 3, cards: 3, pages: 1 });
    // The rows right under the project: each one already holds what is under it.
    const direct = all.filter((r) => (Object.values(ROWS) as string[]).includes(r.name));
    const pageRows = all.filter((r) => r.kind === "browser").length;
    expect(pageRows).toBe(1);
    const under = sum(direct);
    expect({ ...under, pages: under.pages + pageRows }, "what the eye adds up").toEqual(shop);
    // The folder: its two projects.
    const projects = all.filter((r) => r.name === SHOP || r.name === RECIPES);
    expect(own(find(all, FOLDER)), "the folder, open").toEqual(sum(projects));

    // Folded, each says the same.
    await page.getByTestId(`project-chevron-${SHOP}`).click();
    await expect(page.getByRole("treeitem", { name: ROWS.still, exact: true })).toHaveCount(0);
    expect(own(find(await rows(page), SHOP)), "the project, folded").toEqual(shop);
    await page.getByTestId(`folder-chevron-${FOLDER}`).click();
    await expect(page.getByTestId(`project-chevron-${SHOP}`)).toHaveCount(0);
    const folded = await rows(page);
    expect(own(find(folded, FOLDER)), "the folder, folded").toEqual(sum(projects));
    await page.getByTestId(`folder-chevron-${FOLDER}`).click();
    await expect(page.getByTestId(`project-chevron-${SHOP}`)).toBeVisible();

    // The words say what waits for the person, which the number does not.
    await expect(page.getByTestId(`project-board-${SHOP}`)).toHaveAttribute("data-urgent", "true");
    // One at work says so with the mark alone; a project that asks says both, its own number first.
    expect(find(folded, STUDIO).states[0]).toBe("needs-you");
    expect(find(await rows(page), RECIPES).working).toBe(1);
    await expect(page.locator(".row-card", { has: page.getByTestId(`project-toggle-${RECIPES}`) }).locator('.state-sign[data-state="working"]')).toHaveText("");
    expect(find(folded, PHOTOS).states).toEqual([]);
  } finally { await context.close(); }
});

test("under the pointer nothing moves: the circle takes the place of the last pill", async ({ browser, request }) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
  const page = await context.newPage();
  try {
    await openScene(page, request, 288);
    const at = () => page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[aria-label="Topics sidebar"] .row-card :is([data-row-name], .state-sign, .row-count, .row-end-time)')].map((el) => {
      const r = el.getBoundingClientRect();
      return [r.left, r.right, r.top].map((v) => Math.round(v * 10) / 10).join(" ");
    }));
    const pills = page.locator(".row-card").filter({ has: page.locator(".row-counts") }).filter({ has: page.locator("> .row-actions") });
    const targets = [page.getByRole("treeitem", { name: ROWS.both, exact: true }), page.getByRole("treeitem", { name: ROWS.still, exact: true }), pills.filter({ has: page.getByTestId(`project-toggle-${SHOP}`) }), pills.filter({ has: page.getByTestId(`project-toggle-${STUDIO}`) })];
    for (const target of targets) {
      await page.mouse.move(1000, 800);
      await expect(target.locator("> .row-actions")).toHaveCSS("opacity", "0");
      const rest = await at();
      await target.locator("[data-row-name]").first().hover();
      await expect(target.locator("> .row-actions")).toHaveCSS("opacity", "1");
      expect(await at(), "something moved under the pointer").toEqual(rest);
      const circle = (await target.locator("> .row-actions button").last().locator("svg, span").first().boundingBox())!;
      const seen = await target.locator(".row-count").evaluateAll((list) => list.filter((p) => p.getBoundingClientRect().width > 5).map((p) => ({ right: p.getBoundingClientRect().right, out: getComputedStyle(p).opacity === "0" || parseFloat(getComputedStyle(p).clipPath.split(" ")[1] ?? "0") >= p.getBoundingClientRect().width })));
      if (seen.length > 0) {
        expect(seen.at(-1)!.out, "the last pill stays under the circle").toBe(true);
        for (const pill of seen.slice(0, -1)) {
          expect(pill.out).toBe(false);
          expect(pill.right, "the circle over a pill in sight").toBeLessThanOrEqual(circle.x);
        }
      } else await expect(target.locator("> .row-end")).toHaveCSS("opacity", "0");
    }
    // From the keyboard the pill itself can be reached: it stays, and the circle waits.
    await page.mouse.move(1000, 800);
    const board = page.getByTestId(`project-board-${STUDIO}`);
    await page.getByTestId(`project-toggle-${STUDIO}`).focus();
    await page.keyboard.press("Tab");
    await board.focus();
    await expect(board).toHaveCSS("opacity", "1");
    await expect(pills.filter({ has: page.getByTestId(`project-toggle-${STUDIO}`) }).locator("> .row-actions")).toHaveCSS("opacity", "0");
  } finally { await context.close(); }
});
