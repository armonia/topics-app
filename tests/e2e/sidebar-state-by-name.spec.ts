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
import { deleteTask } from "./helpers/api-fixtures";
import { hermetic } from "./fixtures/hermetic";
import { attentionUpdated } from "./helpers/attention";
import { waitForLayoutSettled } from "./helpers/layout";
import { AA_TESTO, paintedContrast } from "./helpers/contrast";
import { cardAtWork, dropRowScene, KIDS, openRowScene, PHOTOS, RECIPES, ROWS, seedRowScene, SHOP, STUDIO, type RowScene } from "./helpers/row-scene";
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
  // The terminal is the pane in front of its project: looked at for a second it is read, and its sign goes. Nobody looks here.
  await page.addInitScript(() => { document.hasFocus = () => false; });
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
        expect(ends.length, JSON.stringify(all.map((r) => [r.name, r.states, r.pillsEnd, r.timeEnd]))).toBeGreaterThan(6);
        expect(Math.max(...ends) - Math.min(...ends), JSON.stringify(all.map((r) => [r.name, r.pillsEnd, r.timeEnd]))).toBeLessThanOrEqual(0.5);
        expect(all.filter((r) => r.pillsEnd !== null && r.timeEnd !== null).map((r) => r.name), "a time after the pills").toEqual([]);
        // The line of the work: on every row of its own at work, from its name to that vertical; never on a colour, never on a quiet one.
        for (const r of all.filter((o) => ["chat", "nested", "terminal", "channel"].includes(o.kind))) {
          expect(!!r.line, `«${r.name}» (${r.states}, ${r.colour})`).toBe(r.states.includes("working") && !r.colour);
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

/** What a press on each pill of a row reaches, along its middle, and whether a command lies over any of them; its coloured number is one. */
const pressed = (row: import("@playwright/test").Locator) => row.evaluate((el) => {
  const pills = [...el.querySelectorAll<HTMLElement>('.row-count, .state-sign:not([data-state="working"])')].filter((p) => p.getBoundingClientRect().width > 5);
  const commands = [...el.querySelectorAll<HTMLElement>(":scope > :is(.row-actions, .row-add) button")].map((b) => b.getBoundingClientRect()).filter((b) => b.width > 0);
  return pills.map((p) => {
    const r = p.getBoundingClientRect();
    return {
      id: p.dataset.testid, opacity: getComputedStyle(p).opacity, covered: commands.some((c) => c.left < r.right - 0.1 && c.right > r.left + 0.1),
      stolen: [r.left + 1, r.left + r.width / 2, r.right - 1].filter((x) => document.elementFromPoint(x, r.top + r.height / 2)?.closest(".row-actions, .row-add")).length,
    };
  });
});

for (const width of [256, 288]) test(`under the pointer nothing moves and no command lies over a pill (${width})`, async ({ browser, request }) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
  const page = await context.newPage();
  try {
    await openScene(page, request, width);
    const at = () => page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[aria-label="Topics sidebar"] .row-card :is([data-row-name], .state-sign, .row-count, .row-end-time)')].map((el) => {
      const r = el.getBoundingClientRect();
      return [r.left, r.right, r.top].map((v) => Math.round(v * 10) / 10).join(" ");
    }));
    const project = (name: string) => page.locator(".row-card").filter({ has: page.getByTestId(`project-toggle-${name}`) });
    for (const target of [...[ROWS.family, ROWS.both, ROWS.unread, ROWS.asks, ROWS.failed, ROWS.still].map((name) => page.getByRole("treeitem", { name, exact: true })), project(SHOP), project(STUDIO)]) {
      await page.mouse.move(1000, 800);
      const rail = target.locator("> .row-actions");
      await expect(rail).toHaveCSS("opacity", "0");
      // The order the column kept while the pointer was in it settles once it leaves: read when nothing moves any more.
      await waitForLayoutSettled(page, '[aria-label="Topics sidebar"]');
      const rest = await at();
      await target.locator("[data-row-name]").first().hover();
      await expect(rail).toHaveCSS("opacity", "1");
      const name = await target.locator("[data-row-name]").first().textContent();
      expect(await at(), `«${name}»: something moved under the pointer`).toEqual(rest);
      const pills = await pressed(target);
      expect(pills.filter((p) => p.covered || p.stolen > 0 || p.opacity !== "1"), `«${name}»: a pill under a command`).toEqual([]);
      // With no counts the time gives its place.
      if (await target.locator(".row-counts").count() === 0) await expect(target.locator("> .row-end")).toHaveCSS("opacity", "0");
    }
    // A press on the pill of a chat is the pill's: nothing begins to close.
    const both = page.getByRole("treeitem", { name: ROWS.both, exact: true });
    const unfolded = await both.getAttribute("aria-expanded");
    await both.locator("button.row-count:not([data-fold])").click();
    await expect(both, "its cards fold").not.toHaveAttribute("aria-expanded", unfolded!);
    await expect(page.locator('.row-actions[data-pending="true"]')).toHaveCount(0);
  } finally { await context.close(); }
});

test("under a finger the circle of the chat in front comes after its pills, and a press on them is theirs", async ({ browser, request }) => {
  const context = await browser.newContext({ viewport: { width: 834, height: 1194 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  try {
    await openScene(page, request, 256);
    const row = page.getByRole("treeitem", { name: ROWS.both, exact: true });
    await row.locator("[data-row-name]").tap();
    await expect(row).toHaveAttribute("aria-selected", "true");
    await expect.poll(async () => (await pressed(row)).length, { timeout: 10_000 }).toBeGreaterThan(0);
    const pills = await pressed(row);
    expect(pills.filter((p) => p.covered || p.stolen > 0 || p.opacity !== "1")).toEqual([]);
    // Nor does the wide target of the last pill take the press of the circle beside it.
    expect(await row.locator("> .row-actions button").last().evaluate((el) => {
      const r = el.getBoundingClientRect();
      return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest("button") === el;
    })).toBe(true);
  } finally { await context.close(); }
});

for (const width of [256, 288, 380]) test(`who works is always read: the other counts leave first, one at a time (${width})`, async ({ browser, request }) => {
  // A card at work beside the one in review: the pill of the board has its second number.
  const { board, id } = await cardAtWork(request, scene, "Prove del pagamento");
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  try {
    await openScene(page, request, width);
    await expect(page.getByTestId(`project-board-${SHOP}`).locator("[data-count]")).toHaveCount(2);
    const read = () => page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[aria-label="Topics sidebar"] .row-card')].flatMap((row) => {
      const name = row.querySelector<HTMLElement>('[data-row-name="project"], [data-row-name="folder"]');
      if (!name) return [];
      const wide = (el?: Element | null) => (el?.getBoundingClientRect().width ?? 0) > 3;
      const own = row.getBoundingClientRect();
      const dots = row.querySelector<HTMLElement>('.state-sign[data-state="working"]');
      const at = dots?.getBoundingClientRect();
      const pill = (id: string) => row.querySelector(`.row-count[data-testid="project-${id}"], .row-count[data-testid="folder-${id}"]`);
      const cards = row.querySelector('.row-count[data-testid^="project-board-"], .row-count[data-testid="folder-board"]');
      const first = [...row.querySelectorAll(".row-count")].filter(wide)[0]?.getBoundingClientRect();
      return [{
        name: name.textContent!, cut: name.scrollWidth > name.clientWidth + 1,
        dots: dots ? { text: dots.textContent, seen: at!.width > 9 && at!.top >= own.top && at!.bottom <= own.bottom && at!.right <= (first?.left ?? own.right) } : null,
        waiting: cards?.querySelector('[data-kind="wait"]') ? wide(cards) : null,
        // In the order they leave: what is not there at all leaves nobody behind.
        out: [cards?.querySelector(".row-figure-more"), pill("pages"), pill("subagents")].map((el) => (el ? wide(el) : null)).filter((seen) => seen !== null),
      }];
    }));
    // The rows as they are, then with the shop and the folder shut.
    for (const step of ["open", "shop shut", "folder shut"]) {
      if (step === "shop shut") await page.getByTestId(`project-chevron-${SHOP}`).click();
      if (step === "folder shut") await page.getByTestId(`folder-chevron-${FOLDER}`).click();
      await page.mouse.move(1000, 800);
      await waitForLayoutSettled(page, '[aria-label="Topics sidebar"]');
      const all = await read();
      const busy = all.filter((r) => r.dots);
      expect(busy.map((r) => r.name), step).toContain(FOLDER);
      for (const r of all) {
        const note = `${step} «${r.name}»: ${JSON.stringify(r)}`;
        // The name gives way last: only once nothing that may leave is left, in a font wider than the app's.
        if (r.cut) expect(r.out.some(Boolean), note).toBe(false);
        if (r.dots) expect(r.dots.seen, note).toBe(true);
        if (r.waiting !== null) expect(r.waiting, note).toBe(true);
        expect(r.out, note).toEqual([...r.out].sort((a, b) => Number(a) - Number(b)));
        if (width === 380) expect(r.out.every(Boolean), note).toBe(true);
      }
      expect(all.find((r) => r.name === FOLDER)!.dots!.text, "how many, not only that").toBe("4");
    }
    await page.screenshot({ path: test.info().outputPath(`who-works-${width}.png`), clip: { x: 0, y: 0, width, height: 700 } });
  } finally {
    await context.close();
    await request.patch(`${E2E_BASE}/api/sidebar-folders/${folder}`, { data: { open: true } });
    await deleteTask(request, board, id).catch(() => {});
  }
});

for (const width of [256, 288]) test(`how many have something for the person: the same count from the chat to the folder (${width})`, async ({ browser, request }) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 }, deviceScaleFactor: 2, locale: "it-IT" });
  const page = await context.newPage();
  try {
    await openScene(page, request, width);
    /** The coloured number of each row, its state and its words; a chat at work with a pinned question says it in its pill. */
    const read = () => page.evaluate(() => Object.fromEntries([...document.querySelectorAll<HTMLElement>('[aria-label="Topics sidebar"] .row-card')].flatMap((row) => {
      const name = row.querySelector<HTMLElement>("[data-row-name]");
      if (!name) return [];
      const sign = row.querySelector<HTMLElement>('.state-sign:not([data-state="working"])');
      return [[`${name.dataset.rowName} ${name.textContent}`, {
        room: name.getBoundingClientRect().width, n: sign ? Number(sign.textContent || 1) : 0, state: sign?.dataset.state ?? null, words: sign?.getAttribute("title") ?? "",
        asks: row.querySelector('[data-testid="questions-chip"]') ? 1 : 0, dots: row.querySelector('.state-sign[data-state="working"]')?.textContent ?? null,
        fill: row.querySelector<HTMLElement>(":scope > .row-end")?.dataset.fill ?? null,
      }]];
    })));
    const shop = `project ${SHOP}`, folderRow = `folder ${FOLDER}`, mother = `chat ${ROWS.family}`;
    await expect.poll(async () => (await read())[shop]?.n, { timeout: 20_000 }).toBeGreaterThan(4);
    const open = await read();
    // The mother: at work, plain, and the one of hers to read.
    expect(open[mother]).toMatchObject({ n: 1, state: "unread", dots: "2", fill: null });
    expect(open[mother]!.words).toBe(`1 da leggere: ${KIDS[1]}`);
    // Her name keeps the room of sixteen letters beside the number and the dots: her cards' total leaves first.
    expect(open[mother]!.room).toBeGreaterThanOrEqual(105);
    // What the eye adds up under the project: its chats, a question in its pill, its terminal.
    const direct = Object.entries(open).filter(([key]) => (Object.values(ROWS) as string[]).some((name) => key === `chat ${name}`) || key.startsWith("terminal "));
    const total = direct.reduce((n, [, r]) => n + r.n + r.asks, 0);
    expect(open[shop]).toMatchObject({ n: total, state: "needs-you", dots: "3", fill: null });
    expect(open[shop]!.words).toMatch(/^2 chiedono, 3 da leggere, 1 errore: /);
    expect(open[folderRow]).toMatchObject({ n: total + open[`project ${RECIPES}`]!.n, state: "needs-you", dots: "4", fill: null });
    await page.screenshot({ path: test.info().outputPath(`for-you-${width}.png`), clip: { x: 0, y: 0, width, height: 700 } });

    // The mother's shut, then the project, then the folder: the same numbers, and the colour of the row once shut.
    await page.getByRole("treeitem", { name: ROWS.family, exact: true }).getByTestId("subagents-accordion").click();
    await expect(page.getByRole("treeitem", { name: KIDS[1], exact: true })).toHaveCount(0);
    expect((await read())[mother]).toMatchObject({ n: 1, state: "unread", dots: "2", fill: null });
    await page.getByTestId(`project-chevron-${SHOP}`).click();
    await expect(page.getByRole("treeitem", { name: ROWS.still, exact: true })).toHaveCount(0);
    expect((await read())[shop]).toMatchObject({ n: total, state: "needs-you", words: open[shop]!.words, fill: "needs-you" });
    await page.getByTestId(`folder-chevron-${FOLDER}`).click();
    await expect(page.getByTestId(`project-chevron-${SHOP}`)).toHaveCount(0);
    expect((await read())[folderRow]).toMatchObject({ n: total, state: "needs-you", dots: "4", fill: "needs-you" });
  } finally {
    await context.close();
    await request.patch(`${E2E_BASE}/api/sidebar-folders/${folder}`, { data: { open: true } });
  }
});
