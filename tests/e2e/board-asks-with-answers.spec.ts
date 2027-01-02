/**
 * THE BOARD ANSWERS WHAT IT ASKS, on the real server: a card stopped on a question of its turn is up top with its
 * answers, a choice has its choices, and a card that lands by itself says so before it gets there.
 *
 * @covers KANBAN-ASK-WORKING-01, KANBAN-REVIEW-OPTIONS-01, KANBAN-LANDING-MARK-01
 */
import { expect, test, type APIRequestContext, type APIResponse, type Browser, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTask, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { boardIdFor, ensureBoardProject } from "./helpers/board-project";
import { openSceneBoard } from "./helpers/board-scene";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
test.use({ video: VIDEO_ON });
test.describe.configure({ timeout: 120_000 });

const STOPPED = "Quale sfondo tengo per il tema scuro?";
const CHOICE = "Il controllo esterno è fermo: unisco senza, o sistemi prima il pagamento?";
const OPEN = "Quale indirizzo e provider chiudo?";
const LOST = "Rinnovo la licenza del programma di fatture?";
const WORDS = "Accendo il riepilogo serale per lo studio? Consiglio sì.";
const SIZES = [
  { width: 390, height: 844, touch: true },
  { width: 1440, height: 900, touch: false },
] as const;

interface Scene { ids: Record<string, string>; boardOf: Record<string, string>; dispose: () => Promise<void> }
let scene: Scene;

const ok = async (res: APIResponse, what: string) => { expect(res.ok(), `${what}: ${res.status()} ${await res.text()}`).toBe(true); return res; };
const idOf = async (res: APIResponse) => ((await res.json()) as { id: string }).id;

/** `manual` waits for a yes, `auto` merges by itself. */
async function seed(browser: Browser, request: APIRequestContext): Promise<Scene> {
  const root = canonicalTmpDir("e2e-asks-answers");
  const ids: Record<string, string> = {};
  const boardOf: Record<string, string> = {};
  const cards: { board: string; id: string }[] = [];
  const topics: string[] = [];
  const boards = { manual: "", auto: "" };
  for (const [key, name] of [["manual", "sito-vetrina"], ["auto", "app-prenotazioni"]] as const) {
    mkdirSync(`${root}/${name}`, { recursive: true });
    writeFileSync(`${root}/${name}/package.json`, JSON.stringify({ name }));
    topics.push((await createTopic(request, name, { projectPath: `${root}/${name}` })).id);
    boards[key] = boardIdFor(`${root}/${name}`);
    await ensureBoardProject(request, boards[key]);
  }
  // The merge switch is the person's: written from the app's own page, as its menu does.
  const person = await browser.newPage();
  await person.goto("/");
  const status = await person.evaluate(async (url) => (await fetch(url, { method: "PATCH", headers: { "content-type": "application/json", "X-Topics-Action-Origin": "interface" }, body: JSON.stringify({ dispatchAutoMerge: true }) })).status, `/api/boards/${boards.auto}/settings`);
  expect(status).toBe(200);
  await person.close();
  const card = async (key: string, board: keyof typeof boards, text: string, column: string) => {
    ids[key] = await idOf(await ok(await request.post(`/api/boards/${boards[board]}/tasks`, { data: { text, status: column } }), text));
    cards.push({ board: boards[board], id: ids[key]! });
    boardOf[key] = boards[board];
  };
  await card("todoAuto", "auto", "Spostare un appuntamento trascinandolo", "todo");
  await card("todoManual", "manual", "Mappa dello studio nella pagina contatti", "todo");
  await card("running", "auto", "Esportare gli appuntamenti del mese", "review");
  await card("stopped", "manual", "Colori del tema scuro", "in_progress");
  await ok(await request.post(`/api/test/tasks/${ids.stopped}/anchored-comment`, {
    data: { author: "agent", messageId: "m-stopped", content: `\`\`\`question\nDomanda a meta' turno:\n\n${STOPPED}\n\nClasse: decisione\n- Grigio caldo\n- Blu notte (consigliata)\n\`\`\`` },
  }), "question");
  const area = await idOf(await ok(await request.post("/api/plan/areas", { data: { projectId: boards.manual, name: "Sito" } }), "area"));
  const goal = await idOf(await ok(await request.post("/api/plan/milestones", { data: { areaId: area, title: "Il sito nuovo in linea" } }), "goal"));
  await ok(await request.put(`/api/plan/links/${ids.stopped}`, { data: { milestoneId: goal } }), "link");
  for (const [key, text, ask, options] of [
    ["choice", "Controllo esterno fermo sul sito", CHOICE, ["Sistemo il pagamento, poi riprova", "Unisci senza il controllo (consigliata)"]],
    ["open", "Chiudere la vecchia casella di posta", OPEN, undefined],
    ["words", "Riepilogo serale delle prenotazioni", WORDS, undefined],
  ] as const) {
    await card(key, "manual", text, "review");
    await ok(await request.patch(`/api/boards/${boards.manual}/tasks/${ids[key]}`, { data: { human_ask: ask, human_ask_class: "decision", ...(options ? { human_ask_options: options } : {}) } }), "ask");
  }
  // Asked in one comment and delivered in the next, as a command-line agent does: its comments carry no message anchor.
  await card("lost", "manual", "Licenza del programma di fatture", "review");
  for (const [messageId, kind, content] of [
    ["m-lost", undefined, `\`\`\`question\n${LOST}\n- Rinnova (consigliata)\n- Non rinnovare\n\`\`\``],
    [" ", "delivery", "Ho preparato il rinnovo, manca solo la scelta."],
  ] as const) {
    await ok(await request.post(`/api/test/tasks/${ids.lost}/anchored-comment`, { data: { author: "agent", messageId, kind, content } }), "lost");
  }
  return {
    ids, boardOf,
    dispose: async () => {
      for (const c of cards.reverse()) await deleteTask(request, c.board, c.id);
      for (const id of topics) await deleteTopic(request, id);
      removeTmpDir(root);
    },
  };
}

test.beforeEach(async ({ browser, request }) => {
  await resetPaneStore(request, []);
  scene = await seed(browser, request);
});
test.afterEach(async () => { await scene?.dispose(); });

const column = (page: Page, name: string) => page.getByTestId(`kanban-column-${name}`).filter({ visible: true });
const cardOf = (page: Page, key: string) => page.locator(`[data-task-card="${scene.ids[key]}"]`).filter({ visible: true });
const commentsOf = async (request: APIRequestContext, page: Page, key: string) => {
  const id = scene.ids[key]!;
  const projectId = ((await (await request.get("/api/all-boards/tasks")).json()) as { tasks: { id: string; projectId: string }[] }).tasks.find((t) => t.id === id)!.projectId;
  const { comments } = (await (await request.get(`/api/boards/${projectId}/tasks/${id}`)).json()) as { comments: { content: string }[] };
  return comments.map((c) => c.content);
};
const filled = "button.bg-emerald-700";

for (const size of SIZES) {
  test(`at ${size.width}: the question of a card at work is above the goals, whole, answered in place`, async ({ browser, request }) => {
    const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, hasTouch: size.touch, isMobile: size.touch, locale: "it-IT", reducedMotion: "reduce" });
    const page = await context.newPage();
    try {
      await openSceneBoard(page, "all");
      await column(page, "in_progress").scrollIntoViewIfNeeded();
      const asks = column(page, "in_progress").getByTestId("working-yours").locator(`[data-task-card="${scene.ids.stopped}"]`);
      await expect(asks.getByTestId("review-ask")).toHaveText(STOPPED);
      await expect(asks.getByTestId("review-answer-0")).toHaveText("Blu notte · consigliata");
      await expect(asks.getByTestId("review-answer-1")).toHaveText("Grigio caldo");
      await expect(asks.getByTestId("card-agent-now"), "«Up to you» says it waits").toHaveCount(0);
      const goal = column(page, "in_progress").getByTestId("goal-card");
      expect((await asks.boundingBox())!.y, "what is asked is above the goals").toBeLessThan((await goal.boundingBox())!.y);
      await expect(asks.getByTestId("review-answers"), "seen without scrolling").toBeInViewport({ ratio: 1 });
      await asks.getByTestId("review-answer-0").click();
      await expect.poll(() => commentsOf(request, page, "stopped"), { timeout: 20_000 }).toContain("Blu notte (consigliata)");
    } finally { await context.close(); }
  });
}

test("a choice has its choices; a question without them has no filled button, whatever its words say", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSceneBoard(page, "all");
  const choice = cardOf(page, "choice");
  await expect(choice.getByTestId("review-answer-0")).toHaveText("Unisci senza il controllo · consigliata");
  await expect(choice.getByTestId("review-answer-1")).toHaveText("Sistemo il pagamento, poi riprova");
  await expect(choice.getByTestId("task-choice-accept")).toHaveCount(0);
  // «Other» shares the row of the last answer when it fits, else starts at the buttons' edge.
  const [last, other] = [(await choice.getByTestId("review-answer-1").boundingBox())!, (await choice.getByTestId("review-answer-other").boundingBox())!];
  if (Math.abs((last.y + last.height / 2) - (other.y + other.height / 2)) > 2) expect(Math.abs(other.x - last.x)).toBeLessThanOrEqual(1);

  for (const key of ["open", "words"]) {
    const asks = cardOf(page, key);
    await expect(asks.getByTestId("review-correct")).toHaveText("Rispondi");
    await expect(asks.locator(filled)).toHaveCount(0);
  }
  // «Approve» answers a yes or no. Asked «which one?» a yes would say nothing (`asksYesNo`): on the card there is only the
  // field, and the approval is in the card's menu like every exit that is not a button.
  await expect(cardOf(page, "words").getByTestId("task-choice-accept")).toHaveText("Approva");
  const open = cardOf(page, "open");
  await expect(open.getByTestId("task-choice-accept")).toHaveCount(0);
  await open.hover();
  await open.getByTestId("card-more").click();
  await expect(page.getByTestId("card-menu").getByTestId("task-choice-accept")).toHaveText("Approva");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("card-menu")).toHaveCount(0);

  // The choices written in the thread are not lost to the delivery that follows them.
  const lost = cardOf(page, "lost");
  await expect(lost.getByTestId("review-ask")).toHaveText(LOST);
  await expect(lost.getByTestId("review-answer-0"), "the thread named it: its pick, and said so").toHaveText("Rinnova · consigliata");
  await expect(lost.getByTestId("review-answer-1")).toHaveText("Non rinnovare");

  await choice.getByTestId("review-answer-1").click();
  await expect.poll(() => commentsOf(request, page, "choice"), { timeout: 20_000 }).toContain("Sistemo il pagamento, poi riprova");
});

for (const size of SIZES) {
  test(`at ${size.width}: a card that lands by itself says so on its first line, and a press changes it`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, hasTouch: size.touch, isMobile: size.touch, locale: "it-IT", reducedMotion: "reduce" });
    const page = await context.newPage();
    try {
      await openSceneBoard(page, "all");
      await column(page, "todo").scrollIntoViewIfNeeded();
      const auto = cardOf(page, "todoAuto");
      const mark = auto.getByTestId("card-landing");
      await expect(mark).toHaveText("entra da sola");
      await expect(cardOf(page, "todoManual")).toBeVisible();
      await expect(cardOf(page, "todoManual").getByTestId("card-landing")).toHaveCount(0);
      const [words, card] = [(await mark.boundingBox())!, (await auto.boundingBox())!];
      expect(words.y - card.y, "on the first line").toBeLessThan(24);
      expect(words.x + words.width, "whole inside the card").toBeLessThanOrEqual(card.x + card.width);
      await mark.click();
      const menu = page.getByTestId("card-landing-menu");
      await expect(menu.getByTestId("card-landing-board")).toHaveText("Come la board: sì");
      await expect(menu.getByTestId("card-landing-no")).toHaveText("Solo dopo il mio sì");
      await expect(page.getByTestId("task-detail-drawer"), "the press opens the choice, not the card").toHaveCount(0);
      await menu.getByTestId("card-landing-no").click();
      await expect(mark).toHaveCount(0);
    } finally { await context.close(); }
  });
}

test("in Review the status line of a card going on says it, and the card's menu offers the same choice", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSceneBoard(page, "all");
  const row = cardOf(page, "running");
  // A seeded «running» has no run behind it and is taken back now and then: it is said again until it is read.
  await expect(async () => {
    const id = scene.ids.running!;
    await ok(await request.post(`/api/test/tasks/${id}/checks`, { data: { state: "running" } }), "checks");
    await ok(await request.patch(`/api/boards/${scene.boardOf.running}/tasks/${id}`, { data: { priority: 3 } }), "touch");
    await expect(row.getByTestId("review-at")).toHaveText("Controlli in corso, poi entra da sola", { timeout: 2_500 });
  }).toPass({ timeout: 30_000 });
  await row.getByTestId("card-landing").click();
  await expect(page.getByTestId("card-landing-menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await cardOf(page, "todoAuto").click({ button: "right" });
  await page.getByTestId("card-menu-landing").click();
  await expect(page.getByTestId("card-menu-landing-board")).toHaveText("Come la board: sì");
  await expect(page.getByTestId("card-menu-landing-no")).toHaveText("Solo dopo il mio sì");
});
