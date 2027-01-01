/**
 * «Per te», the page the board opens on: one request at a time, ten answered in a row by number and Enter, one taken
 * back, one put off, one written, the next one opening each time. With it the number of the Board button, «Read it» on a
 * piece of news and the phone. The two tests that walk the ten also leave their frames, to be cut into a clip.
 *
 * @covers KANBAN-108, KANBAN-REVIEW-DECIDE-01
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
  await expect(page.locator(`[data-for-you-row="${scene.ids[0]}"]`)).toBeVisible({ timeout: 30_000 });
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

test.describe("on a computer", () => {
  test.use({ viewport: { width: 1440, height: 900 }, colorScheme: "dark" });

  test("the board opens on «Per te», with the number of the Board button and who is working", async ({ page }) => {
    await openBoard(page);
    await expect(page.getByTestId("for-you-position")).toContainText(String(REQUESTS.length));
    await expect(page.getByTestId("sidebar-board-generale")).toContainText(String(REQUESTS.length));
    // Three rows of a group and «N more»; opened, the button folds it back.
    const more = page.getByTestId("for-you-more-decide");
    await expect(more).toHaveText(`Altre ${REQUESTS.length - 3}`);
    await more.click();
    await expect(more).toHaveText("Mostra meno");
    await expect(page.getByTestId("for-you-working")).toBeVisible();
    // «Tutte le card» is the board of columns, one tap away.
    await page.getByTestId("board-page").getByText("Tutte le card").click();
    await expect(page.getByTestId("kanban-columns-row")).toBeVisible();
    await expect(page.getByTestId("for-you-view")).toHaveCount(0);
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
    // The group's heading, «1 of N», the Board button and the projects' rows: read together, at one instant.
    const numbers = () => page.evaluate(() => ({
      group: document.querySelector('[data-testid="for-you-group-decide"] h3 span')?.textContent,
      of: document.querySelector('[data-testid="for-you-position"]')?.textContent?.split(" ").at(-1),
      board: document.querySelector('[data-testid="sidebar-board-generale"] [data-testid="board-count-review"]')?.textContent,
    }));
    const all = String(REQUESTS.length);
    await expect.poll(numbers).toEqual({ group: all, of: all, board: all });
    await look(page);
    await request(page).locator('[data-answer-option="0"]').click();
    const less = String(REQUESTS.length - 1);
    await expect(page.getByTestId("for-you-undo")).toBeVisible();
    expect(await numbers()).toEqual({ group: less, of: less, board: less });
    await page.getByTestId("for-you-undo").getByTestId("review-undo").click();
    await expect(page.getByTestId("for-you-undo")).toHaveCount(0);
    expect(await numbers()).toEqual({ group: all, of: all, board: all });
  });

  test("a yes-or-no with no answers of its own: «No» puts the cursor where the reason is written", async ({ page }) => {
    await openBoard(page);
    await page.getByTestId("for-you-more-decide").click();
    await page.locator(`[data-for-you-row="${scene.ids.at(-1)}"]`).getByTestId("for-you-row").click();
    await look(page);
    await page.getByTestId("review-answer-no").click();
    await expect(page.getByTestId("for-you-field")).toBeFocused();
    await expect(page.getByTestId("for-you-undo")).toHaveCount(0);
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
    await page.locator(`[data-for-you-row="${scene.ids[0]}"]`).getByTestId("for-you-row").click();
    await expect(page.getByTestId("review-answer-read")).toBeVisible();
    await expect(page.getByTestId("for-you-answers").locator("button")).toHaveCount(1);
    await expect(page.getByTestId("review-answer-later")).toBeVisible();
  });
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: "dark" });

  test("the list, then a request full screen, ten in a row under the thumb", async ({ page }, info) => {
    await openBoard(page);
    await expect(page.getByTestId("for-you-working")).toBeVisible();
    await page.locator(`[data-for-you-row="${scene.ids[0]}"]`).getByTestId("for-you-row").tap();
    await expect(request(page)).toHaveAttribute("data-task-id", scene.ids[0]!);
    await tenInARow(page, info, true);
    // The title row's arrow leads back to the list.
    await page.getByTestId("phone-title-row").getByTestId("nav-back").tap();
    await expect(page.getByTestId("for-you-list")).toBeVisible();
    await expect(request(page)).toHaveCount(0);
  });
});
