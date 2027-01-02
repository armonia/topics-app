/**
 * A card's question is still open when the server restarts, and the person answers it on the card: the question stands
 * once in the chat and once in the card's thread, and the agent is handed the answer once. Only the model is scripted.
 *
 * @covers ASK-03
 */
import { expect, test, type APIRequestContext } from "@playwright/test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { createTopic, deleteTask, deleteTopic, resetPaneStore, resetProjectPanes, seedProjectPane } from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { openAddMenuItem } from "./helpers/add-menu";
import { projectRow } from "./helpers/project-row";
import { boardIdFor, ensureBoardProject } from "./helpers/board-project";
import { E2E_BASE, E2E_HOME } from "./helpers/test-server";
import { restartTestServer } from "./helpers/restart-test-server";
import { installFakeAnthropic, startFakeAnthropic, type FakeAnthropic, type FakeRound } from "./helpers/fake-anthropic-api";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
test.use({ viewport: { width: 1440, height: 900 }, video: VIDEO_ON });
test.describe.configure({ timeout: 240_000 });

const QUESTION = "Quale colore tengo per la pagina?";
const ANSWER = "Verde salvia";
const MODEL = "topics:claude-sonnet-5-5";

type Read = { task: { assignedTopicId: string | null; status: string }; comments: { id: string; author: string; content: string }[] };
type Message = { role: string; content: unknown };

test("a card's question answered on the card after a restart: asked once, answered once @nightly", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "ASK-03" });
  const stamp = `${Date.now()}`;
  const root = canonicalTmpDir("e2e-restart-card-question");
  const path = `${root}/Riavvio`;
  const board = boardIdFor(path);
  const workspace = mkdtempSync(join(tmpdir(), "restart-card-question-"));
  let fake: FakeAnthropic | null = null;
  let undoFake: (() => void) | null = null;
  let project = "";
  let taskId = "";
  let session = "";

  const read = async (api: APIRequestContext) => (await (await api.get(`${E2E_BASE}/api/boards/${board}/tasks/${taskId}`)).json()) as Read;
  const asked = (comments: Read["comments"]) => comments.filter((c) => c.content.includes(QUESTION)).length;

  try {
    const script: FakeRound[] = [
      { tools: [{ name: "ask_user_question", input: { questions: [{ class: "decision", question: QUESTION, header: "Colore", options: [{ label: "Blu notte" }, { label: ANSWER }], multiSelect: false }] } }] },
    ];
    fake = await startFakeAnthropic({ cardask: script });
    undoFake = installFakeAnthropic(E2E_HOME, fake.baseUrl);
    expect((await request.post("/api/test/native-runtime", { data: { on: true, workspace } })).ok()).toBe(true);
    mkdirSync(path, { recursive: true });
    writeFileSync(`${path}/package.json`, JSON.stringify({ name: `riavvio-${stamp}` }));
    project = (await createTopic(request, "Riavvio", { projectPath: path })).id;
    await ensureBoardProject(request, board);
    expect((await request.patch(`/api/boards/${board}/settings`, { data: { autoDispatch: true, dispatchUseWorktree: false } })).ok()).toBe(true);
    const born = await request.post(`/api/boards/${board}/tasks`, { data: { text: `Colori ${stamp} SCEN:cardask`, status: "todo", model: MODEL } });
    expect(born.ok(), await born.text()).toBe(true);
    taskId = ((await born.json()) as { id: string }).id;
    // Once it has the answer the agent looks at the board (not at its card: the answer is there, and it is counted below),
    // and waits for the test to write what comes next.
    script.push({ tools: [{ name: "list_tasks", input: {} }], holdMs: 20_000, releasable: "hold" });
    await expect.poll(async () => asked((await read(request)).comments), { timeout: 90_000, message: "the question is on the card" }).toBe(1);
    session = (await read(request)).task.assignedTopicId!;
    const toolUseId = fake.requests.find((r) => r.scen === "cardask" && r.round === 0)!.toolUseIds[0]!;

    await restartTestServer();

    await resetPaneStore(request, []);
    await resetProjectPanes(request, path);
    await seedProjectPane(request, path);
    await goToApp(page);
    const projects = page.getByRole("button", { name: /sezione Progetti/ });
    if ((await projects.count()) > 0 && (await projects.getAttribute("aria-expanded")) === "false") await projects.click();
    await projectRow(page, /Riavvio/).click();
    await expect(page.getByTestId("project-window")).toBeVisible({ timeout: 15_000 });
    await (await openAddMenuItem(page, "new-tab-create-kanban")).click();
    await page.getByTestId("kanban-board").locator(`[data-task-card="${taskId}"]`).getByText(`Colori ${stamp}`).click();
    const drawer = page.getByTestId("task-detail-drawer");
    await drawer.getByTestId("task-question-options").getByRole("button", { name: new RegExp(ANSWER) }).click();

    await expect.poll(() => fake!.requests.filter((r) => r.scen === "cardask" && r.round >= 1).length, { timeout: 60_000, message: "the agent went on with the answer" }).toBeGreaterThan(0);
    // It does what an agent does: it delivers, with a line for what the person said, and only then its turn ends.
    const answered = (await read(request)).comments.find((c) => c.author === "user" && c.content.includes(ANSWER))!;
    const tag = answered.id.replace(/[^a-zA-Z0-9]/g, "").slice(0, 6);
    script.push(
      { tools: [{ name: "update_task", input: { task_id: taskId, status: "review", summary: `**Cosa e perché**: la pagina ha il suo colore.\n[f:${tag}] sì: il colore scelto è in pagina` } }] },
      { text: "FINE-cardask", holdMs: 2_000 },
    );
    fake.release("cardask");
    // What the tool answered, read from the next round: a refused delivery says why here.
    const told = () => JSON.stringify((fake!.requests.find((r) => r.scen === "cardask" && r.round === 3)?.messages.at(-1) as Message | undefined)?.content ?? "");
    await expect.poll(told, { timeout: 30_000, message: "the delivery is taken" }).toMatch(/→ review|delivery accepted/);
    // Sooner than the minute the server waits before it takes up a turn that delivered nothing: it is this turn that delivers.
    await expect.poll(async () => (await read(request)).task.status, { timeout: 45_000, message: "the card is delivered by the turn that had the answer" }).toBe("review");
    // A message queued behind the turn would leave now.
    await new Promise((r) => setTimeout(r, 5_000));

    // Every user block the model was ever handed with the answer in it, in the longest conversation it saw.
    const conversations = fake.requests.filter((r) => r.scen === "cardask").map((r) => (r.messages as Message[])
      .filter((m) => m.role === "user")
      .flatMap((m) => (Array.isArray(m.content) ? m.content : [m.content]))
      .filter((block) => JSON.stringify(block).includes(ANSWER)).length);
    expect(Math.max(...conversations), "the agent was handed the answer once").toBe(1);

    const thread = (await read(request)).comments;
    expect(asked(thread), "the question stands once in the card's thread").toBe(1);
    expect(thread.filter((c) => c.content.includes("risposta dalla chat"))).toHaveLength(0);

    await test.info().attach("card-after-restart", { body: await page.screenshot(), contentType: "image/png" });

    // From the card, the way a person gets there: the chat of a card's agent is born archived and has no row of its own.
    await drawer.getByTestId("task-open-session-tab").click();
    const panel = page.locator(`[data-testid="chat-panel"][data-chat-topic-id="${session}"]`);
    const row = panel.locator(`[data-testid="tool-call-row-${toolUseId}"]`);
    // Three actions in a row stand as one closed group: opened, as who wants to read them does.
    await expect(async () => {
      if (!(await row.count())) await panel.getByTestId("tool-group-toggle").first().click({ timeout: 2_000 });
      await expect(row).toHaveCount(1, { timeout: 2_000 });
    }, "the question stands once in the chat").toPass({ timeout: 30_000 });
    await expect(row, "and it reads as answered").not.toHaveAttribute("data-status", "waiting_for_input");
    await expect(panel.locator('[data-testid^="tool-input-form-"]')).toHaveCount(0);
    await test.info().attach("chat-after-restart", { body: await page.screenshot(), contentType: "image/png" });
  } finally {
    await request.patch(`/api/boards/${board}/settings`, { data: { autoDispatch: false } }).catch(() => {});
    if (taskId) await deleteTask(request, board, taskId).catch(() => {});
    for (const id of [session, project]) if (id) await deleteTopic(request, id).catch(() => {});
    await request.post("/api/test/native-runtime", { data: { on: false } }).catch(() => {});
    undoFake?.();
    await fake?.close();
    rmSync(workspace, { recursive: true, force: true });
    removeTmpDir(root);
  }
});
