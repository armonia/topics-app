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
const YES = "Accendo il riepilogo serale per lo studio? Consiglio sì.";
const SIZES = [
  { width: 390, height: 844, touch: true },
  { width: 1440, height: 900, touch: false },
] as const;

interface Scene { ids: Record<string, string>; dispose: () => Promise<void> }
let scene: Scene;

const ok = async (res: APIResponse, what: string) => { expect(res.ok(), `${what}: ${res.status()} ${await res.text()}`).toBe(true); return res; };
const idOf = async (res: APIResponse) => ((await res.json()) as { id: string }).id;

/** `manual` waits for a yes, `auto` merges by itself. */
async function seed(browser: Browser, request: APIRequestContext): Promise<Scene> {
  const root = canonicalTmpDir("e2e-asks-answers");
  const ids: Record<string, string> = {};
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
  };
  await card("todoAuto", "auto", "Spostare un appuntamento trascinandolo", "todo");
  await card("todoManual", "manual", "Mappa dello studio nella pagina contatti", "todo");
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
    ["yes", "Riepilogo serale delle prenotazioni", YES, undefined],
  ] as const) {
    await card(key, "manual", text, "review");
    await ok(await request.patch(`/api/boards/${boards.manual}/tasks/${ids[key]}`, { data: { human_ask: ask, human_ask_class: "decision", ...(options ? { human_ask_options: options } : {}) } }), "ask");
  }
  return {
    ids,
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
      await expect(asks.getByTestId("review-answer-0")).toHaveText("Blu notte");
      await expect(asks.getByTestId("review-answer-1")).toHaveText("Grigio caldo");
      const goal = column(page, "in_progress").getByTestId("goal-card");
      expect((await asks.boundingBox())!.y, "what is asked is above the goals").toBeLessThan((await goal.boundingBox())!.y);
      await expect(asks.getByTestId("review-answers"), "seen without scrolling").toBeInViewport({ ratio: 1 });
      await asks.getByTestId("review-answer-0").click();
      await expect.poll(() => commentsOf(request, page, "stopped"), { timeout: 20_000 }).toContain("Blu notte (consigliata)");
    } finally { await context.close(); }
  });
}

test("a choice has its choices; a question without them is replied to, unless a yes was recommended", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSceneBoard(page, "all");
  const choice = cardOf(page, "choice");
  await expect(choice.getByTestId("review-answer-0")).toHaveText("Unisci senza il controllo");
  await expect(choice.getByTestId("review-answer-1")).toHaveText("Sistemo il pagamento, poi riprova");
  await expect(choice.getByTestId("task-choice-accept")).toHaveCount(0);

  const open = cardOf(page, "open");
  await expect(open.locator(filled)).toHaveText("Rispondi");
  await expect(open.getByTestId("task-choice-accept")).toHaveText("Approva");

  await expect(cardOf(page, "yes").locator(filled)).toHaveText("Approva");

  await choice.getByTestId("review-answer-1").click();
  await expect.poll(() => commentsOf(request, page, "choice"), { timeout: 20_000 }).toContain("Sistemo il pagamento, poi riprova");
});

test("only the card that lands by itself is marked, and its menu changes that", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSceneBoard(page, "all");
  const auto = cardOf(page, "todoAuto");
  await expect(auto.getByTestId("card-landing")).toHaveAttribute("title", /senza chiedertelo/);
  await expect(cardOf(page, "todoManual")).toBeVisible();
  await expect(cardOf(page, "todoManual").getByTestId("card-landing")).toHaveCount(0);
  await auto.click({ button: "right" });
  await page.getByTestId("card-menu-landing").click();
  await page.getByTestId("card-menu-landing-no").click();
  await expect(auto.getByTestId("card-landing")).toHaveCount(0);
});
