/**
 * sidebar-work-line.spec.ts - twenty pieces of work in the column: each says its time and has its line.
 *
 * WHY. A row at work, a chat's or a card's, has its line on its lowest pixels:
 * the time worked on the road of its estimate, or the bare dotted road where
 * there is no estimate. Twenty of them must stay readable and cost nothing. What only a real
 * page can say is here: a row keeps its height, a name does not move when the
 * line comes, a stopped line asks for no drawing, a running one for one small
 * step per tick. The pictures are the proof for the eye, at the four widths.
 *
 * The board feed is answered here (the edge of the system): one real card
 * seeded through the API, copied onto twenty real chats.
 *
 * @covers KANBAN-WORK-METER-02
 */
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { attentionUpdated } from "./helpers/attention";
import { goToApp } from "./helpers";
import { createTopic, deleteTask, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectIdForPath } from "../../shared/board";
import { fetchWhole } from "./helpers/whole-answer";

hermetic(test);

/** A real folder: a project's board exists only once a chat is bound to its path. The server resolves links (macOS keeps its temporary folder behind one), and the board id comes from the resolved path. */
const PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), "bottega-")));
const BOARD_ID = projectIdForPath(PROJECT_DIR);

const MIN = 60_000;
/** The CI uploads this folder as an artifact. */
const SHOTS = "test-results/countdown-shots";

/** Minutes worked, first estimate, revised one, what the clock does. Real spread: most early, some late, one with no history. */
type Work = { name: string; min: number; first?: number; revised?: number; still?: "question" | "load"; failed?: true };
const WORKS: Work[] = [
  { name: "Rifare la pagina dei prezzi", min: 28, first: 40, revised: 65 },
  { name: "Modulo di iscrizione alla newsletter", min: 0, first: 35 },
  { name: "Menu della settimana in tre lingue", min: 47, first: 62 },
  { name: "Importare gli ordini dal vecchio gestionale", min: 112, first: 60, revised: 95 },
  { name: "Foto dei piatti sulla scheda del ristorante", min: 18, first: 40, still: "question" },
  { name: "Scrivere la guida per i camerieri", min: 14 },
  { name: "Leggere le fatture dalla posta", min: 31, first: 55 },
  { name: "Calendario delle prenotazioni", min: 6, first: 24 },
  { name: "Ricevute in PDF", min: 9, first: 12, revised: 20 },
  { name: "Ricerca nel catalogo", min: 22, first: 30 },
  { name: "Promemoria ai clienti", min: 3, first: 18 },
  { name: "Pagina dei contatti", min: 11, first: 15 },
  { name: "Tariffe per i gruppi", min: 52, first: 40, revised: 65 },
  { name: "Copia di sicurezza del sito", min: 18, first: 40, failed: true },
  { name: "Traduzioni in tedesco", min: 34, first: 90, still: "load" },
  { name: "Statistiche delle vendite", min: 71, first: 80, revised: 140 },
  { name: "Accesso con il telefono", min: 25, first: 50 },
  { name: "Buoni regalo", min: 8, first: 33 },
  { name: "Mappa dei negozi", min: 16, first: 21, revised: 38 },
  { name: "Orari dei giorni festivi", min: 1, first: 10 },
];

test.describe("the column with twenty pieces of work", () => {
  test.describe.configure({ timeout: 180_000, mode: "serial" });
  let cardId = "";
  let projectChat = "";
  const topics: string[] = [];

  test.beforeAll(async ({ request }) => {
    projectChat = (await createTopic(request, "Bottega online", { projectPath: PROJECT_DIR })).id;
    const res = await request.post(`${E2E_BASE}/api/boards/${BOARD_ID}/tasks`, { data: { text: WORKS[0].name, status: "todo" } });
    expect(res.ok(), await res.text()).toBe(true);
    cardId = ((await res.json()) as { id: string }).id;
    for (const w of WORKS) {
      const topic = await createTopic(request, w.name);
      topics.push(topic.id);
      // Work has always said something: the row has its second line before the clock starts.
      await request.post(`${E2E_BASE}/api/topics/${topic.id}/system-message`, { data: { content: "Comincio dal testo della pagina" } });
    }
  });

  test.afterAll(async ({ request }) => {
    if (cardId) await deleteTask(request, BOARD_ID, cardId).catch(() => {});
    for (const id of [...topics, projectChat]) if (id) await deleteTopic(request, id).catch(() => {});
  });

  /** `working` = the feed carries the twenty cards; `clocks` = their clocks run. */
  async function open(page: Page, request: APIRequestContext, o: { working: boolean; clocks?: boolean; openedBy?: string; minutes?: Record<number, number> }): Promise<Locator> {
    await page.unroute(/\/api\/all-boards\/tasks(\?|$)/);
    await page.route(/\/api\/all-boards\/tasks(\?|$)/, async (route) => {
      const body = (await (await fetchWhole(route)).json()) as { tasks: Array<Record<string, unknown>> };
      const model = body.tasks.find((t) => t.id === cardId);
      const now = Date.now();
      const cards = o.working && model ? WORKS.map((w, i) => ({
        ...model, id: `${cardId.slice(0, -2)}${String(i).padStart(2, "0")}`, text: w.name, status: "in_progress", dispatchState: "working", assignedTopicId: topics[i], ...(o.openedBy ? { openerTopicId: o.openedBy } : {}), agentMs: (o.minutes?.[i] ?? w.min) * MIN,
        ...(w.failed ? { status: "todo", dispatchState: "failed", assignedTopicId: null, topicId: topics[i] } : w.still ? { workHeld: { since: new Date(now - 12 * MIN).toISOString(), reason: w.still } } : o.clocks === false ? {} : { workSince: new Date(now).toISOString() }),
        ...(w.first ? { estimate: { firstMs: w.first * MIN, reviseAtMs: w.revised ? w.first * 0.7 * MIN : null, revisedMs: w.revised ? w.revised * MIN : null } } : {}),
      })) : [];
      await route.fulfill({ json: { ...body, tasks: [...body.tasks, ...cards] } });
    });
    // Each chat of a card at work is at work, as its agent would say.
    await page.routeWebSocket(/\/ws(?:\?|$)/, (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((m) => server.send(m));
      server.onMessage((m) => {
        ws.send(m);
        if (o.working && String(m).includes('"attention:init"')) for (const [i, w] of WORKS.entries()) if (!w.failed) ws.send(JSON.stringify(attentionUpdated(`topic:${topics[i]}`, { state: "working" })));
      });
    });
    await resetPaneStore(request, topics);
    await goToApp(page);
    const sidebar = page.locator('[aria-label="Topics sidebar"]');
    await expect(sidebar.locator(`[data-order-id="${topics[0]}"]`)).toBeVisible({ timeout: 20_000 });
    if (o.openedBy) {
      // By its arrow: with a mouse the row's circle is over the last chip (LAYOUT-46).
      const arrow = sidebar.locator(`[data-order-id="${o.openedBy}"]`).getByTestId("subagents-accordion");
      await expect(arrow).toBeVisible({ timeout: 20_000 });
      if ((await arrow.getAttribute("aria-expanded")) !== "true") await arrow.click();
      // Every card with an estimate draws its line, but for the two that wait: they say what for. A failed one is not nested.
      await expect(sidebar.getByTestId("topic-card-row").getByTestId("work-line")).toHaveCount(WORKS.filter((w) => w.first && !w.still && !w.failed).length, { timeout: 20_000 });
    } else if (o.working) {
      await expect(sidebar.getByTestId("row-work-time").first()).toBeVisible({ timeout: 20_000 });
    }
    return sidebar;
  }

  /** What the eye reads: the painted colour, whatever syntax the engine gives it back in. */
  const inkOf = (dot: Locator) => dot.evaluate((el) => {
    const px = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d")!;
    px.fillStyle = getComputedStyle(el).backgroundColor;
    px.fillRect(0, 0, 1, 1);
    const [r, g, b] = px.getImageData(0, 0, 1, 1).data;
    return r > 2 * Math.max(g, b) ? "red" : r > 180 && g > 90 && b < 90 ? "amber" : `rgb ${r} ${g} ${b}`;
  });

  const boxes = (sidebar: Locator) => sidebar.evaluate((root, ids) => ids.map((id) => {
    const row = root.querySelector(`[data-order-id="${id}"] .row-card`)!;
    const r = row.getBoundingClientRect();
    const name = row.querySelector('[data-row-name="chat"]')!.getBoundingClientRect();
    return { height: r.height, x: name.x - r.x, y: name.y - r.y };
  }), topics);

  for (const view of [{ width: 1440, height: 1000 }, { width: 375, height: 812 }]) {
    test(`a line comes and no row grows, no name moves (${view.width})`, async ({ page, request }) => {
      await page.setViewportSize(view);
      const before = await boxes(await open(page, request, { working: false }));
      const after = await boxes(await open(page, request, { working: true }));
      expect(after).toEqual(before);
    });
  }

  test("a chat's row says how long it has worked, has its line and stays one line of words", async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    const sidebar = await open(page, request, { working: true });
    const row = (i: number) => sidebar.locator(`[data-order-id="${topics[i]}"]`);
    for (const i of [0, 3, WORKS.findIndex((w) => !w.first)]) await expect(row(i).getByTestId("row-work-time")).toHaveText(`${WORKS[i].min} min`.replace("112 min", "1 h 52"));
    // An estimate draws the line, none leaves the road alone, and one that waits has neither.
    const lines = (i: number) => Promise.all(["work-line", "row-line-bare"].map((id) => row(i).getByTestId(id).count()));
    for (const [i, w] of WORKS.entries()) if (!w.failed) await expect.poll(() => lines(i), { message: w.name }).toEqual(w.still ? [0, 0] : w.first ? [1, 0] : [0, 1]);
    // From the first letter of the name to where the time ends, inside the row.
    const spans = await sidebar.locator(".row-line").evaluateAll((els) => els.map((el) => {
      const card = el.closest(".row-card")!; const box = el.getBoundingClientRect(); const own = card.getBoundingClientRect();
      return { name: card.querySelector("[data-row-name]")!.textContent, left: box.left - card.querySelector("[data-row-name]")!.getBoundingClientRect().left, right: box.right - card.querySelector(".row-end")!.getBoundingClientRect().right, out: box.bottom > own.bottom, words: box.top < card.querySelector("[data-row-name]")!.getBoundingClientRect().top + own.height / 2 - 3 };
    }));
    for (const s of spans) {
      expect(Math.abs(s.left), JSON.stringify(s)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(s.right), JSON.stringify(s)).toBeLessThanOrEqual(0.5);
      expect([s.out, s.words], JSON.stringify(s)).toEqual([false, false]);
    }
    expect(new Set((await boxes(sidebar)).map((b) => b.height)).size, "one height").toBe(1);
  });

  test("a card under the chat that opened it has the same line, and its name stays in the middle", async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    const sidebar = await open(page, request, { working: true, openedBy: topics[0] });
    const rows = sidebar.getByTestId("topic-card-row");
    const card = (i: number) => rows.filter({ hasText: WORKS[i].name });
    await expect(card(3).getByTestId("work-line")).toHaveAttribute("data-over", "true");
    await expect(card(3).locator('[data-part="late"]')).toBeVisible();
    expect(await inkOf(card(3).locator('[data-part="now"]')), "the dot of a late one is amber").toBe("amber");
    // On time and re-estimated is not late: no amber.
    await expect(card(0).locator('[data-part="late"]')).toHaveCount(0);
    // A failed card is not nested under its chat: the board keeps it.
    await expect(rows).toHaveCount(WORKS.filter((w) => !w.failed).length);
    await expect(card(0).getByTestId("work-line")).toBeVisible();
    await expect(card(0).getByTestId("row-work-time")).toHaveText("28 min");
    // The two that wait say what for in words, in place of the line, and keep their time.
    for (const [i, words] of [[4, "Ferma: domanda"], [14, "Ferma: carico"]] as const) {
      const held = rows.filter({ hasText: WORKS[i].name });
      await expect(held.getByTestId("card-held")).toHaveText(words);
      await expect(held.getByTestId("work-line")).toHaveCount(0);
      await expect(held.getByTestId("row-work-time")).toHaveText(`${WORKS[i].min} min`);
    }
    await expect(rows.getByTestId("card-held")).toHaveCount(2);
    const off = await rows.evaluateAll((els) => els.map((el) => {
      const row = el.getBoundingClientRect();
      const name = el.querySelector(".truncate")!.getBoundingClientRect();
      return Math.abs(name.y + name.height / 2 - (row.y + row.height / 2));
    }));
    expect(Math.max(...off)).toBeLessThanOrEqual(1);
    await sidebar.screenshot({ path: `${SHOTS}/column-cards-under-chat.png` });
  });

  test("the cards under a chat at 375, with a finger", async ({ browser, request }) => {
    const context = await browser.newContext({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });
    try {
      const sidebar = await open(await context.newPage(), request, { working: true, openedBy: topics[0] });
      const rows = sidebar.getByTestId("topic-card-row");
      await expect(rows.first().getByTestId("work-line")).toBeVisible();
      await rows.first().scrollIntoViewIfNeeded();
      const seen = await rows.evaluateAll((els) => els.map((el) => {
        const box = (e: Element) => e.getBoundingClientRect();
        const row = box(el); const name = box(el.querySelector(".truncate")!); const time = box(el.querySelector('[data-testid="row-work-time"]')!); const mark = el.querySelector('[data-part="mark"]'); const held = el.querySelector('[data-testid="card-held"]');
        // The name's letters end 7px under its middle, tails included: the marks start below them.
        // A time that does not fit whole beside the name leaves the line: then nothing can lie over it.
        const end = time.top < row.top + row.height / 2 ? time.left : row.right;
        return { height: Math.round(row.height), nameOverTime: name.right > (held ? box(held).left : end) + 0.5 || (!!held && box(held).right > end + 0.5), lineOut: !!mark && (box(mark).bottom > row.bottom || box(mark).top < name.y + name.height / 2 + 7) };
      }));
      expect(seen).toEqual(seen.map(() => ({ height: 40, nameOverTime: false, lineOut: false })));
      await sidebar.screenshot({ path: `${SHOTS}/column-cards-under-chat-375-touch.png` });
    } finally {
      await context.close();
    }
  });

  test("work of days says its figure whole beside the name, or leaves the row to the name", async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    const sidebar = await open(page, request, { working: true, minutes: { 5: 12 * 1440 + 23 * 60, 6: 28 * 60, 7: 23 * 60 + 59 } });
    for (const [i, text] of [[5, "12 g 23 h"], [6, "1 g 4 h"], [7, "23 h 59"]] as const) {
      const row = sidebar.locator(`[data-order-id="${topics[i]}"]`);
      await expect(row.getByTestId("row-work-time")).toHaveText(text);
      const fit = await row.evaluate((el) => {
        const time = el.querySelector('[data-testid="row-work-time"]')!;
        const ink = document.createRange(); ink.selectNodeContents(time);
        const name = el.querySelector('[data-row-name="chat"]')!.getBoundingClientRect();
        const card = el.querySelector(".row-card")!.getBoundingClientRect();
        const t = ink.getBoundingClientRect();
        // The name wins (LAYOUT-47): a time it leaves no room for goes out whole, never in part.
        const out = t.top >= card.top + card.height / 2 + 9;
        return { whole: out || (t.left >= name.right && t.right <= card.right), nameCut: !out && el.querySelector('[data-row-name="chat"]')!.scrollWidth > name.width + 1 };
      });
      expect(fit, text).toEqual({ whole: true, nameCut: false });
    }
    await sidebar.screenshot({ path: `${SHOTS}/column-days.png` });
  });

  test("a sub-agent's row under its chat says its own time", async ({ page, request }) => {
    const child = await createTopic(request, "Revisore dei testi");
    try {
      // The same link a spawned agent has with the chat that launched it.
      const moved = await request.post(`${E2E_BASE}/api/topics/${child.id}/move`, { data: { parent: topics[7] }, headers: { "X-Topics-Action-Origin": "interface" } });
      expect(moved.ok(), await moved.text()).toBe(true);
      await page.setViewportSize({ width: 1440, height: 1000 });
      let waiting = false;
      const agent = (id: string, parentTopicId: string, state: string) => ({
        kind: "agent", id, name: "Revisore dei testi", runtime: "topics", state, preview: "", parentTopicId,
        startedAt: new Date(Date.now() - 4 * MIN - 5_000).toISOString(), estimate: { firstMs: 12 * MIN, reviseAtMs: null, revisedMs: null },
      });
      await page.route(/\/api\/live-work(\?|$)/, (route) => route.fulfill({ json: { agents: waiting
        ? [agent(child.id, topics[7], "awaiting"), agent("grandchild", child.id, "working")]
        : [agent(child.id, topics[7], "working")] } }));
      const sidebar = await open(page, request, { working: false });
      await sidebar.locator(`[data-order-id="${topics[7]}"]`).getByTestId("subagents-accordion").click();
      const row = sidebar.locator(".row-card", { hasText: "Revisore dei testi" });
      await expect(row).toHaveAttribute("data-row-state", "working");
      await expect(row.getByTestId("row-work-time")).toHaveText("4 min");
      await sidebar.screenshot({ path: `${SHOTS}/column-sub-agent.png` });

      // Its turn closed, it waits on work of its own: still at work, for whoever looks at the column.
      waiting = true;
      const again = await open(page, request, { working: false });
      if (!(await row.isVisible())) await again.locator(`[data-order-id="${topics[7]}"]`).getByTestId("subagents-accordion").click();
      await expect(row).toHaveAttribute("data-row-state", "working");
      await sidebar.screenshot({ path: `${SHOTS}/column-sub-agent-waiting.png` });
    } finally {
      await deleteTopic(request, child.id).catch(() => {});
    }
  });

  /**
   * What the page does in `ms` of its own time: changes under the rows, layouts and style passes, main thread time.
   * The test drives the page's clock, so a window of ticks costs what the ticks cost and not their waiting.
   */
  async function cost(page: Page, sidebar: Locator, ms: number) {
    // Layouts and thread time have a channel in Chromium only: WebKit gives the changes and the animations.
    const cdp = page.context().browser()?.browserType().name() === "chromium" ? await page.context().newCDPSession(page) : null;
    await cdp?.send("Performance.enable");
    const read = async (): Promise<Record<string, number>> => cdp ? Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value])) : {};
    const a = await read();
    const watch = await sidebar.evaluateHandle((root) => {
      const seen = { changes: 0, stop: () => {} };
      const count = (records: MutationRecord[]) => { seen.changes += records.filter((r) => (r.target as Element).closest?.('[data-testid="work-line"], [data-testid="row-work-time"]') ?? r.target.parentElement?.closest('[data-testid="row-work-time"]')).length; };
      const observer = new MutationObserver(count);
      observer.observe(root, { subtree: true, attributes: true, childList: true, characterData: true });
      seen.stop = () => { count(observer.takeRecords()); observer.disconnect(); };
      return seen;
    });
    await page.clock.runFor(ms);
    const seen = await sidebar.evaluate((root, w) => {
      w.stop();
      return { changes: w.changes, animations: root.getAnimations({ subtree: true }).filter((x) => ((x.effect as KeyframeEffect).target as Element | null)?.closest('[data-testid="work-line"]')).length };
    }, watch);
    const b = await read();
    if (!cdp) return seen;
    const spent = (k: string) => Math.round((b[k] - a[k]) * 1000);
    return { ...seen, layouts: b.LayoutCount - a.LayoutCount, styles: b.RecalcStyleCount - a.RecalcStyleCount, layoutMs: spent("LayoutDuration"), scriptMs: spent("ScriptDuration"), taskMs: spent("TaskDuration") };
  }

  test("twenty stopped lines ask for nothing, twenty running ones for one step per tick", async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    const WINDOW = 21_000;
    await page.clock.install();
    await open(page, request, { working: false });
    // The first window is the boot's own work: measured and thrown away.
    await cost(page, page.locator('[aria-label="Topics sidebar"]'), 3_000);
    const without = await cost(page, page.locator('[aria-label="Topics sidebar"]'), WINDOW);
    const stopped = await open(page, request, { working: true, clocks: false, openedBy: topics[0] });
    await cost(page, stopped, 3_000);
    const still = await cost(page, stopped, WINDOW);
    const running = await open(page, request, { working: true, openedBy: topics[0] });
    await cost(page, running, 3_000);
    const moving = await cost(page, running, WINDOW);
    console.log(`[sidebar-work-line] in ${WINDOW} ms\n  no work  ${JSON.stringify(without)}\n  stopped  ${JSON.stringify(still)}\n  running  ${JSON.stringify(moving)}`);
    expect(still.animations + moving.animations).toBe(0);
    // Stopped: a held row counts its minutes of wait in its label, two rows of the twenty, at most once a minute.
    expect(still.changes).toBeLessThanOrEqual(8);
    // Running: two ticks of ten seconds, a handful of positions and labels per row.
    expect(moving.changes).toBeGreaterThan(0);
    expect(moving.changes).toBeLessThanOrEqual(20 * 2 * 8);
  });

  for (const scheme of ["light", "dark"] as const) {
    for (const width of [375, 768, 1440, 3440]) {
      test(`twenty rows at ${width}px, ${scheme}`, async ({ page, request }) => {
        await page.emulateMedia({ colorScheme: scheme });
        await page.setViewportSize({ width, height: width < 800 ? 1180 : 1000 });
        const sidebar = await open(page, request, { working: true, openedBy: topics[0] });
        await page.evaluate(() => document.fonts.ready);
        await sidebar.screenshot({ path: `${SHOTS}/column-${width}-${scheme}.png` });
        await page.screenshot({ path: `${SHOTS}/column-page-${width}-${scheme}.png` });
        // Nothing of a line runs out of its row.
        const out = await sidebar.getByTestId("work-line").evaluateAll((els) => els.filter((e) => {
          const row = e.closest(".row-card")!.getBoundingClientRect();
          return [...e.querySelectorAll("[data-part]")].some((p) => { const b = p.getBoundingClientRect(); return b.left < row.left || b.right > row.right || b.top < row.top || b.bottom > row.bottom; });
        }).length);
        expect(out).toBe(0);
      });
    }
  }
});
