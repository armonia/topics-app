/**
 * «Per te», the page the board opens on: one request at a time, ten answered in a row by number and Enter, one taken
 * back, one put off, one written, the next one opening each time. With it the number of the Board button, «Read it» on a
 * piece of news and the phone. The two tests that walk the ten also leave their frames, to be cut into a clip.
 *
 * @covers KANBAN-108, KANBAN-REVIEW-DECIDE-01, KANBAN-FOR-YOU-LIST-01
 */
import { expect, type Page, type TestInfo } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { test } from "./fixtures/layout.fixture";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTask, deleteTopic, holdDispatchReconcile, resetPaneStore } from "./helpers/api-fixtures";
import { boardIdFor, ensureBoardProject } from "./helpers/board-project";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";

hermetic(test, { boardOpens: "for-you" });
test.describe.configure({ timeout: 180_000, mode: "serial" });

/** What each request asks; the class says whether its number leaves at once or waits for Enter. */
const REQUESTS: ReadonlyArray<{ name: string; project: string; ask: string; cls: string; options: string[] }> = [
  { name: "Modulo di contatto", project: "Sito vetrina", ask: "Va bene il testo «Ti rispondiamo entro domani»?", cls: "decision", options: ["Va bene (consigliata)", "Scrivi entro 24 ore"] },
  { name: "Pagamento rifiutato", project: "App prenotazioni", ask: "Al cliente rifiutato proponiamo il bonifico?", cls: "decision", options: ["Sì", "No, solo un'altra carta"] },
  { name: "Ordini del mese", project: "Gestionale ordini", ask: "Il file per il commercialista parte ogni primo del mese?", cls: "decision", options: ["Ogni primo del mese (consigliata)", "Solo a richiesta"] },
  { name: "Foto della galleria", project: "Sito vetrina", ask: "Le dodici foto nuove vanno online oggi?", cls: "public", options: ["Sì, online", "No, aspetta"] },
  { name: "Promemoria", project: "App prenotazioni", ask: "Il promemoria parte alle 18 del giorno prima?", cls: "decision", options: ["Alle 18", "Alle 12"] },
  { name: "Scorta minima", project: "Gestionale ordini", ask: "Compro il servizio di posta a 4 euro al mese?", cls: "money", options: ["Sì, compralo", "No"] },
  { name: "Mappa", project: "Sito vetrina", ask: "Sotto la mappa metto l'indirizzo da copiare?", cls: "decision", options: ["Sì", "No"] },
  { name: "Agenda", project: "App prenotazioni", ask: "Spostando un appuntamento avviso il cliente?", cls: "people", options: ["Avvisalo", "Non avvisarlo"] },
  { name: "Listino", project: "Gestionale ordini", ask: "La colonna del prezzo si sceglie una volta per fornitore?", cls: "decision", options: ["Una volta (consigliata)", "Ogni volta"] },
  { name: "Prezzi sul telefono", project: "Sito vetrina", ask: "I tre piani stanno uno sotto l'altro?", cls: "decision", options: ["Sì", "Affiancati e si scorre"] },
  { name: "Orari", project: "App prenotazioni", ask: "La pausa pranzo si vede in agenda?", cls: "decision", options: ["Sì", "No"] },
  { name: "Resi", project: "Gestionale ordini", ask: "Un reso riapre l'ordine o ne crea uno nuovo?", cls: "decision", options: ["Riapre", "Nuovo"] },
  { name: "Newsletter", project: "Sito vetrina", ask: "Che cosa scriviamo a chi si iscrive?", cls: "decision", options: [] },
  { name: "Buoni regalo", project: "App prenotazioni", ask: "I buoni regalo scadono dopo un anno?", cls: "decision", options: ["Un anno", "Mai"] },
  { name: "Chiusura estiva", project: "Sito vetrina", ask: "Chiudiamo due settimane ad agosto?", cls: "decision", options: [] },
];

interface Scene { ids: string[]; boards: string[]; session: string; working: string; dispose: () => Promise<void> }

async function seed(page: Page): Promise<Scene> {
  const request = page.request;
  const temp = `${canonicalTmpRoot()}/e2e-for-you-${Date.now()}`;
  // Projects of one name (another run's) are told apart by the folder that holds them: it has a name a person reads.
  const root = `${temp}/Studio`;
  const made: Array<{ board: string; id: string }> = [];
  // Folders named as the projects read on screen: a topic on each would register them twice, and the name grows a code.
  for (const p of ["Sito vetrina", "App prenotazioni", "Gestionale ordini"]) {
    mkdirSync(`${root}/${p}`, { recursive: true });
    writeFileSync(`${root}/${p}/package.json`, JSON.stringify({ name: p }));
    await ensureBoardProject(request, boardIdFor(`${root}/${p}`));
  }
  const create = async (project: string, data: Record<string, unknown>) => {
    const board = boardIdFor(`${root}/${project}`);
    const res = await request.post(`/api/boards/${board}/tasks`, { data: { createdBy: "agent:board", source: "riunione del lunedì", ...data } });
    expect(res.ok(), `POST ${String(data.text)}: ${res.status()}`).toBe(true);
    const id = ((await res.json()) as { id: string }).id;
    made.push({ board, id });
    return { board, id };
  };
  const ids: string[] = [];
  const boards: string[] = [];
  // Seeded last first, and dated a minute apart: the page reads the newest first, so this is the order of the list.
  for (const [i, r] of REQUESTS.entries()) {
    const card = await create(r.project, { text: r.name, status: "review", description: r.ask });
    const patch = { humanAsk: r.ask, humanAskClass: r.cls, ...(r.options.length ? { humanAskOptions: r.options } : {}) };
    expect((await request.patch(`/api/boards/${card.board}/tasks/${card.id}`, { data: patch })).ok()).toBe(true);
    expect((await request.post(`/api/test/tasks/${card.id}/review-at`, { data: { at: new Date(Date.now() - (i + 1) * 60_000).toISOString() } })).ok()).toBe(true);
    ids.push(card.id);
    boards.push(card.board);
  }
  const session = (await createTopic(request, "Promemoria al lavoro")).id;
  const working = await create("App prenotazioni", { text: "Spedire il promemoria del giorno prima", status: "in_progress" });
  // A `working` chip with no live turn behind it is an orphan the server puts back in the queue every ten seconds.
  await holdDispatchReconcile(request, 60_000);
  expect((await request.post(`/api/test/tasks/${working.id}/bind-topic`, { data: { topicId: session, dispatchState: "working" } })).ok()).toBe(true);
  await resetPaneStore(request, []);
  return {
    ids, boards, session, working: working.id,
    dispose: async () => {
      for (const c of made.reverse()) await deleteTask(request, c.board, c.id);
      await deleteTopic(request, session);
      removeTmpDir(temp);
    },
  };
}

let scene: Scene;
test.beforeEach(async ({ page }) => { scene = await seed(page); });
test.afterEach(async () => { await scene.dispose(); });

/** A clean window: nothing remembered, the board is asked for and nothing else is said about which page. */
async function openBoard(page: Page) {
  // The guard of the answer keys is a clock: the page's is held by the test, which moves it instead of sleeping.
  await page.clock.install();
  await page.goto("/");
  await expect(async () => {
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "board" } })));
    await expect(page.getByTestId("for-you-view")).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  await expect(page.locator(`[data-for-you-row="${scene.ids[1]}"]`)).toBeVisible({ timeout: 30_000 });
}

const request = (page: Page) => page.getByTestId("for-you-request");
const current = (page: Page) => request(page).getAttribute("data-task-id");
const onServer = async (page: Page, i: number) =>
  ((await (await page.request.get(`/api/boards/${scene.boards[i]}/tasks/${scene.ids[i]}`)).json()) as { task: { status: string } }).task.status;

/** A frame every 150 ms, named by its millisecond: the clip is cut from these (the recorder of a shared node wrote none). */
function film(page: Page, info: TestInfo) {
  const dir = info.outputPath("frames");
  mkdirSync(dir, { recursive: true });
  const began = Date.now();
  let on = true;
  const loop = (async () => {
    while (on) {
      await page.screenshot({ path: `${dir}/${String(Date.now() - began).padStart(7, "0")}.jpg`, type: "jpeg", quality: 80 }).catch(() => {});
      await new Promise((r) => setTimeout(r, 150));
    }
  })();
  return async () => { on = false; await loop; };
}

/** Longer than a reflex: a key pressed as a card appears is ignored, on purpose (`answerKeys`). */
const look = (page: Page) => page.clock.fastForward(1_100);

/** The number of an answer; where it commits the person, the number only chooses and Enter gives it. */
async function byNumber(page: Page, at: number) {
  const before = await current(page);
  await page.keyboard.press(String(at));
  if (await page.getByTestId("for-you-chosen").isVisible({ timeout: 800 }).catch(() => false)) {
    await look(page);
    await page.keyboard.press("Enter");
  }
  await expect(request(page)).not.toHaveAttribute("data-task-id", before!);
}

async function tenInARow(page: Page, info: TestInfo, tap: boolean) {
  const stop = film(page, info);
  const seen: string[] = [];
  const give = async (at: number) => {
    seen.push((await current(page))!);
    await look(page);
    if (tap) {
      const before = await current(page);
      await page.locator(`[data-testid="for-you-answers"] [data-answer-option="${at - 1}"]`).tap();
      await expect(request(page)).not.toHaveAttribute("data-task-id", before!);
    } else await byNumber(page, at);
  };
  const press = (testId: string) => (tap ? page.getByTestId(testId).tap() : page.getByTestId(testId).click());

  await give(1);
  await give(2);
  await give(1);
  // Taken back: the one just answered opens again, and is answered differently.
  const taken = seen.pop()!;
  await look(page);
  const undo = page.getByTestId("for-you-undo").getByTestId("review-undo");
  if (tap) await undo.tap(); else await undo.click();
  await expect(request(page)).toHaveAttribute("data-task-id", taken);
  await give(2);
  await give(1);
  await give(1);
  // Put off: nothing is sent, the next one opens.
  const putOff = (await current(page))!;
  await look(page);
  await press("review-answer-later");
  await expect(request(page)).not.toHaveAttribute("data-task-id", putOff);
  await give(1);
  await give(1);
  await give(1);
  // Written by hand.
  const written = (await current(page))!;
  await look(page);
  await page.getByTestId("for-you-field").fill("Sì, ma scrivi anche l'orario di chiusura");
  await look(page);
  await page.getByTestId("for-you-field").press("Enter");
  await expect(request(page)).not.toHaveAttribute("data-task-id", written);
  seen.push(written);
  await give(1);
  await stop();
  expect(new Set(seen).size, "ten different requests were answered").toBeGreaterThanOrEqual(10);
  return { seen, putOff };
}

/** The first scroller inside `testId` that has something to scroll: where it stands, after moving it by `by`. */
const scrolled = (page: Page, testId: string, by = 0) => page.evaluate(([id, move]) => {
  const host = document.querySelector(`[data-testid="${id}"]`);
  const els = host ? [host, ...host.querySelectorAll("*")] : [];
  const el = els.find((e) => e.scrollHeight - e.clientHeight > 80 && /auto|scroll/.test(getComputedStyle(e).overflowY));
  if (!el) return -1;
  if (move) el.scrollTop = move as number;
  return Math.round(el.scrollTop);
}, [testId, by] as const);

/** Under every question, project and time stand on one line, in a line of one height, with or without an icon. */
async function oneLine(page: Page) {
  const lines = await page.getByTestId("for-you-requests").getByTestId("for-you-row").evaluateAll((rows) => rows.map((row) => {
    const meta = row.lastElementChild!;
    const words = meta.firstElementChild!.querySelector(".truncate")!.getBoundingClientRect();
    const age = meta.lastElementChild!.getBoundingClientRect();
    return { off: Math.round(Math.abs(words.top - age.top) * 2) / 2, height: Math.round(meta.getBoundingClientRect().height), icon: !!row.querySelector("[data-gesture]") };
  }));
  expect(lines.filter((l) => l.off > 0.5 || l.height !== 16)).toEqual([]);
  return lines;
}

/** One list, one row a request, no command but the two pages and the search; and the way to all cards and back. */
async function oneList(page: Page, tap: boolean) {
  const view = page.getByTestId("for-you-view");
  const rows = page.getByTestId("for-you-requests").locator("[data-for-you-row]");
  await expect(rows).toHaveCount(REQUESTS.length);
  await expect(view.locator("h3, h4")).toHaveCount(0);
  // A plain question has no icon: only what asks to look or to use one's hands says so.
  await expect(rows.locator("[data-gesture]")).toHaveCount(0);
  await oneLine(page);
  await expect(page.getByTestId("board-filters-open")).toHaveCount(0);
  await expect(page.getByTestId("project-filter")).toHaveCount(0);
  const press = async (name: string) => { const at = page.getByTestId("board-page").getByText(name); if (tap) await at.tap(); else await at.click(); };

  // Read down the list, then leave.
  expect(await scrolled(page, "for-you-scroll", 160)).toBe(160);
  const read = tap ? null : await page.getByTestId("for-you-request").getAttribute("data-task-id");
  await press("Tutte le card");
  await expect(page.getByTestId("kanban-columns-row")).toBeVisible();
  await expect(page.getByTestId("board-filters-open")).toHaveCount(1);
  await expect.poll(() => scrolled(page, "kanban-columns-row")).toBeGreaterThanOrEqual(0);
  await scrolled(page, "kanban-columns-row", 120);
  const column = await scrolled(page, "kanban-columns-row");
  expect(column).toBeGreaterThan(0);

  // Back: the same request, the same point of the list; and the columns as they were left.
  await press("Per te");
  await expect(rows).toHaveCount(REQUESTS.length);
  await expect.poll(() => scrolled(page, "for-you-scroll")).toBe(160);
  if (read) await expect(page.getByTestId("for-you-request")).toHaveAttribute("data-task-id", read);
  await press("Tutte le card");
  await expect.poll(() => scrolled(page, "kanban-columns-row")).toBe(column);
}

test.describe("on a computer", () => {
  test.use({ viewport: { width: 1440, height: 900 }, colorScheme: "dark" });

  test("the board opens on «Per te», with the number of the Board button and who is working", async ({ page }) => {
    await openBoard(page);
    await expect(page.getByTestId("for-you-position")).toContainText(String(REQUESTS.length));
    await expect(page.getByTestId("sidebar-board-generale")).toContainText(String(REQUESTS.length));
    // What does not wait for you is one closed row after the last request, who is at work first.
    await expect(page.getByTestId("for-you-working-row")).toHaveCount(0);
    await expect(page.getByTestId("for-you-scroll").getByTestId("for-you-aside-toggle")).toHaveText(/Non aspettano te · \d+/);
    await page.getByTestId("for-you-aside-toggle").click();
    await expect(page.getByTestId("for-you-working-row")).toHaveCount(1);
    // All cards: the board of columns, one tap away.
    await page.getByTestId("board-page").getByText("Tutte le card").click();
    await expect(page.getByTestId("kanban-columns-row")).toBeVisible();
    await expect(page.getByTestId("for-you-view")).toHaveCount(0);
  });

  test("one list, one number on the button, the bell and the rows; all cards and back to the same point", async ({ page }) => {
    // A low window: ten rows with no headings are shorter than a full one, and there would be nothing to scroll.
    await page.setViewportSize({ width: 1440, height: 480 });
    await openBoard(page);
    const all = String(REQUESTS.length);
    await expect(page.getByTestId("sidebar-board-generale").getByTestId("board-count-review")).toHaveText(all);
    await expect(page.getByTestId("inbox-count")).toHaveText(all);
    await oneList(page, false);
  });

  test("the Board tile keeps its number under the pointer and the focus, the closing circle after it", async ({ page }) => {
    await openBoard(page);
    const tile = page.getByTestId("sidebar-board-generale");
    const badge = tile.getByTestId("board-count-review");
    // The closing circle is a drawn ring inside its button, not an icon.
    const circle = tile.locator(".row-actions button > span").first();
    const after = async () => {
      await expect(badge).toHaveCSS("opacity", "1");
      await expect(tile.locator(".row-actions")).toHaveCSS("opacity", "1");
      const [n, x] = [await badge.boundingBox(), await circle.boundingBox()];
      expect(x!.x, "the circle starts where the number has ended").toBeGreaterThanOrEqual(n!.x + n!.width);
    };
    await tile.hover();
    await after();
    await page.mouse.move(700, 500);
    await page.keyboard.press("Shift");
    await tile.focus();
    await after();
  });

  test("no tile of the nav row loses a pixel of its glyph, at rest or under the pointer", async ({ page }) => {
    await openBoard(page);
    // Both doors with their tab open: each one then has the closing circle.
    await page.getByTestId("sidebar-agents").click();
    await page.getByTestId("sidebar-board-generale").click();
    await expect(page.locator('[data-testid="sidebar-nav-row"] .row-actions')).toHaveCount(2);
    // The figures are written by hand: a hundred cards are not a scene, and what is measured here is the layout.
    const figures = (needs: string, work: number) => page.evaluate(([n, w]) => {
      for (const tile of document.querySelectorAll('[data-testid="sidebar-nav-row"] .nav-tile')) {
        const box = tile.querySelector(".nav-tile-figures")!;
        const model = document.querySelector('[data-testid="board-count-review"]')!;
        box.querySelectorAll("[data-measured]").forEach((e) => e.remove());
        box.querySelectorAll(":scope > *").forEach((e) => ((e as HTMLElement).style.display = "none"));
        for (const [cls, text] of [["nav-tile-badge", n], ["nav-tile-side", String(w)]]) {
          const el = model.cloneNode(true) as HTMLElement;
          el.classList.remove("nav-tile-badge", "nav-tile-side");
          el.classList.add(cls as string, ...(cls === "nav-tile-side" ? ["order-1"] : []));
          el.removeAttribute("data-testid");
          el.removeAttribute("style");
          el.setAttribute("data-measured", cls as string);
          if (cls === "nav-tile-side") el.setAttribute("data-digits", String(text!.length));
          el.textContent = text as string;
          box.appendChild(el);
        }
      }
    }, [needs, work] as const);
    const measure = (name: string) => page.getByTestId(name).evaluate((tile) => {
      const glyph = tile.querySelector(".nav-tile-glyph > svg")!.getBoundingClientRect();
      const badge = tile.querySelector('[data-measured="nav-tile-badge"]') as HTMLElement;
      const b = badge.getBoundingClientRect();
      const t = tile.getBoundingClientRect();
      const circle = tile.querySelector(".row-actions button > span");
      const shown = !!circle && getComputedStyle(circle.closest(".row-actions")!).opacity === "1";
      return {
        glyph: Math.round(glyph.width * 10) / 10,
        whole: badge.scrollWidth <= badge.clientWidth && b.left >= t.left && b.right <= t.right,
        covered: shown && circle!.getBoundingClientRect().left < b.right - 0.5,
        px: { tile: t.width, badgeEnd: b.right - t.left, circleStart: circle ? circle.getBoundingClientRect().left - t.left : 0 },
      };
    });
    // The column at its narrowest and at 288: the row is 12px less than the column, and the row is what the rules read.
    for (const column of [248, 288]) {
      await page.getByTestId("sidebar-nav-row").evaluate((row, w) => { (row as HTMLElement).style.width = `${w - 12}px`; }, column);
      for (const [needs, work] of [["25", 1], ["25", 12], ["99+", 128]] as const) {
        await figures(needs, work);
        for (const name of ["sidebar-agents", "sidebar-board-generale"]) {
          const what = `${name}, column ${column}, ${needs} waiting and ${work} at work`;
          await page.mouse.move(700, 500);
          await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
          const rest = await measure(name);
          expect(rest, `${what}, at rest`).toMatchObject({ glyph: 14, whole: true, covered: false });
          await page.getByTestId(name).hover();
          await expect(page.getByTestId(name).locator(".row-actions")).toHaveCSS("opacity", "1");
          const over = await measure(name);
          expect(over, `${what}, under the pointer ${JSON.stringify(over.px)}`).toMatchObject({ glyph: 14, whole: true, covered: false });
        }
      }
    }
  });

  test("ten in a row by number and Enter, one taken back, one put off, one written", async ({ page }, info) => {
    await openBoard(page);
    const { putOff } = await tenInARow(page, info, false);
    // Past the pause the answers have left; what was put off was never answered.
    await expect.poll(() => onServer(page, 0), { timeout: 30_000 }).not.toBe("review");
    expect(await onServer(page, scene.ids.indexOf(putOff))).toBe("review");
  });

  test("an answer held is out of every number at once, and «Undo» puts it back in all of them", async ({ page }) => {
    await openBoard(page);
    // The rows still asking, «1 of N» and the Board button: read together, at one instant.
    const numbers = () => page.evaluate(() => ({
      rows: String(document.querySelectorAll('[data-testid="for-you-requests"] [data-for-you-row]:not([data-answered])').length),
      of: document.querySelector('[data-testid="for-you-position"]')?.textContent?.split(" ").at(-1),
      board: document.querySelector('[data-testid="sidebar-board-generale"] [data-testid="board-count-review"]')?.textContent,
    }));
    const all = String(REQUESTS.length);
    await expect.poll(numbers).toEqual({ rows: all, of: all, board: all });
    await look(page);
    await request(page).locator('[data-answer-option="0"]').click();
    const less = String(REQUESTS.length - 1);
    await expect(page.getByTestId("for-you-undo")).toBeVisible();
    expect(await numbers()).toEqual({ rows: less, of: less, board: less });
    await page.getByTestId("for-you-undo").getByTestId("review-undo").click();
    await expect(page.getByTestId("for-you-undo")).toHaveCount(0);
    expect(await numbers()).toEqual({ rows: all, of: all, board: all });
  });

  test("a yes-or-no with no answers of its own: «No» puts the cursor where the reason is written", async ({ page }) => {
    await openBoard(page);
    await page.locator(`[data-for-you-row="${scene.ids.at(-1)}"]`).getByTestId("for-you-row").click();
    await look(page);
    await page.getByTestId("review-answer-no").click();
    await expect(page.getByTestId("for-you-field")).toBeFocused();
    await expect(page.getByTestId("for-you-undo")).toHaveCount(0);
  });

  test("a row that asks for the hands says so, and keeps the time on the line of its project", async ({ page }) => {
    await page.route("**/api/all-boards/tasks*", async (route) => {
      const res = await route.fetch({ headers: { ...route.request().headers(), "if-none-match": "" } });
      const body = (await res.json()) as { tasks: Array<{ id: string; humanAskKind?: string }> };
      for (const t of body.tasks) if (t.id === scene.ids[1]) t.humanAskKind = "hands";
      await route.fulfill({ response: res, json: body });
    });
    await openBoard(page);
    await expect(page.locator(`[data-for-you-row="${scene.ids[1]}"] [data-gesture="do"]`)).toHaveCount(1);
    const lines = await oneLine(page);
    expect(lines.filter((l) => l.icon)).toHaveLength(1);
    expect(lines.length).toBeGreaterThan(1);
  });

  test("news asks nothing: one button, and out of the count", async ({ page }) => {
    // The server does not send the kind of a question yet: the field is laid over the answer, as the server will say it.
    await page.route("**/api/all-boards/tasks*", async (route) => {
      // Without the validator of the last read: a «not modified» has no body to change.
    const res = await route.fetch({ headers: { ...route.request().headers(), "if-none-match": "" } });
      const body = (await res.json()) as { tasks: Array<{ id: string; humanAskKind?: string }> };
      for (const t of body.tasks) if (t.id === scene.ids[0]) t.humanAskKind = "news";
      await route.fulfill({ response: res, json: body });
    });
    await openBoard(page);
    await expect(page.getByTestId("for-you-position")).toContainText(String(REQUESTS.length - 1));
    // News is not among the requests: one closed row under them.
    await expect(page.locator(`[data-for-you-row="${scene.ids[0]}"]`)).toHaveCount(0);
    await expect(page.getByTestId("for-you-news-toggle")).toContainText("1 notizia");
    await page.getByTestId("for-you-news-toggle").click();
    await expect(page.getByTestId("for-you-requests").locator(`[data-for-you-row="${scene.ids[0]}"]`)).toHaveCount(0);
    await page.locator(`[data-for-you-row="${scene.ids[0]}"]`).getByTestId("for-you-row").click();
    await expect(page.getByTestId("review-answer-read")).toBeVisible();
    await expect(page.getByTestId("for-you-answers").locator("button")).toHaveCount(1);
    await expect(page.getByTestId("review-answer-later")).toBeVisible();
  });
});

test.describe("on a phone", () => {
  // Short enough for the list to scroll whatever the font makes a row: at 844 it barely did, and in WebKit it did not.
  test.use({ viewport: { width: 390, height: 667 }, hasTouch: true, isMobile: true, colorScheme: "dark" });

  test("one list, no command but the pages and the search; all cards and back to the same point", async ({ page }) => {
    await openBoard(page);
    await oneList(page, true);
  });

  test("the list, then a request full screen, ten in a row under the thumb", async ({ page }, info) => {
    await openBoard(page);
    await expect(page.getByTestId("for-you-aside")).toBeAttached();
    await page.locator(`[data-for-you-row="${scene.ids[0]}"]`).getByTestId("for-you-row").tap();
    await expect(request(page)).toHaveAttribute("data-task-id", scene.ids[0]!);
    await tenInARow(page, info, true);
    // The title row's arrow leads back to the list.
    await page.getByTestId("phone-title-row").getByTestId("nav-back").tap();
    await expect(page.getByTestId("for-you-list")).toBeVisible();
    await expect(request(page)).toHaveCount(0);
  });

  // 27/12: «on the phone I do not see the field while I write, the keyboard goes over it». The keys as iOS reports them:
  // the page keeps its size, the visual viewport loses them.
  for (const size of [{ width: 375, height: 667, keys: 260 }, { width: 390, height: 844, keys: 335 }]) {
    for (const cls of ["decision", "irreversible"]) {
      test(`while writing at ${size.width} the keyboard covers nothing: question, first answer, field and send (${cls})`, async ({ page }, info) => {
        // The class is written with its question, never alone.
        const { ask, options } = REQUESTS[3]!;
        const told = await page.request.patch(`/api/boards/${scene.boards[3]}/tasks/${scene.ids[3]}`, { data: { humanAsk: ask, humanAskClass: cls, humanAskOptions: options } });
        expect((await told.json()) as object, await told.text()).toMatchObject({ humanAskClass: cls });
        await page.setViewportSize({ width: size.width, height: size.height });
        await openBoard(page);
        await page.locator(`[data-for-you-row="${scene.ids[3]}"]`).getByTestId("for-you-row").tap();
        await expect(request(page)).toHaveAttribute("data-task-id", scene.ids[3]!);
        const field = page.getByTestId("for-you-field");
        await field.tap();
        await field.fill("Sì, ma solo le prime sei");
        await page.evaluate((height) => {
          const vv = window.visualViewport!;
          Object.defineProperty(vv, "height", { configurable: true, value: height });
          vv.dispatchEvent(new Event("resize"));
        }, size.height - size.keys);
        await expect(page.locator('html[data-keyboard="open"]')).toHaveCount(1);
        const pieces = {
          question: page.getByTestId("for-you-ask"), answer: page.getByTestId("for-you-answers").locator("[data-answer-option]").first(),
          field, send: page.getByTestId("for-you-send"), ...(cls === "irreversible" ? { warning: page.getByTestId("cannot-undo") } : {}),
        };
        // How many points of each are over the keys, over the top, or under something else.
        const covered = () => Promise.all(Object.entries(pieces).map(async ([name, piece]) => {
          const miss = await piece.evaluate((el, bottom) => {
            const r = el.getBoundingClientRect();
            const points = [[r.left + r.width / 2, r.top + 3], [r.left + r.width / 2, r.bottom - 3]] as const;
            const free = points.every(([x, y]) => { const at = document.elementFromPoint(x, y); return !!at && (el.contains(at) || at.contains(el)); });
            return Math.ceil(Math.max(0, r.bottom - bottom, -r.top)) || (free ? 0 : -1);
          }, size.height - size.keys);
          return miss === 0 ? "" : `${name} ${miss}`;
        })).then((all) => all.filter(Boolean));
        await expect.poll(covered).toEqual([]);
        await page.screenshot({ path: info.outputPath(`writing-${cls}-${size.width}.png`), clip: { x: 0, y: 0, width: size.width, height: size.height - size.keys } });
      });
    }
  }
});
