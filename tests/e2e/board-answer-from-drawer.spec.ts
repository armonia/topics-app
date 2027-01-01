/**
 * A question asked at work, answered FROM THE DRAWER: the agent gets that choice, once, and nothing is done to the
 * delivery. The question is a deletion, so the drawer's own «Approva» under it must never stand for the yes.
 *
 * @covers KANBAN-REVIEW-CARD-01
 */
import { expect } from "@playwright/test";
import { test } from "./fixtures/layout.fixture";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTask, deleteTopic, holdDispatchReconcile, patchTopic, resetPaneStore } from "./helpers/api-fixtures";
import { boardIdFor, ensureBoardProject } from "./helpers/board-project";
import { installFakeAnthropic, startFakeAnthropic, type FakeAnthropic } from "./helpers/fake-anthropic-api";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { E2E_BASE, E2E_HOME } from "./helpers/test-server";
import { mkdirSync } from "node:fs";

hermetic(test);

const YES = "Sì, cancellali";
const ASKED = { class: "irreversible", question: "Posso cancellare da GitHub i tre rami vecchi?", short: "Cancello i tre rami vecchi?", yes: "Spariscono da GitHub.", options: [{ label: YES, description: "Sono superati.", recommended: true }, { label: "No, tienili", description: "Restano dove sono." }] };

test("a deletion asked at work, answered in the drawer, reaches the agent once and touches no delivery", async ({ page, request }) => {
  const undo: Array<() => unknown> = [];
  let fake: FakeAnthropic | undefined;
  try {
    const root = canonicalTmpDir("e2e-drawer-answer");
    undo.push(() => removeTmpDir(root));
    const path = `${root}/sito`;
    mkdirSync(path, { recursive: true });
    fake = await startFakeAnthropic({ panel: [{ tools: [{ name: "ask_open_question", input: ASKED }] }, { text: "Intanto aspetto." }, { text: "Ricevuto." }] });
    undo.push(() => fake!.close());
    undo.push(installFakeAnthropic(E2E_HOME, fake.baseUrl));
    expect((await request.post("/api/test/native-runtime", { data: { on: true, workspace: root } })).ok()).toBe(true);
    undo.push(() => request.post("/api/test/native-runtime", { data: { on: false } }));
    const board = boardIdFor(path);
    await ensureBoardProject(request, board);
    const topic = await createTopic(request, "Agente rami vecchi", { projectPath: path });
    undo.push(() => deleteTopic(request, topic.id));
    await patchTopic(request, topic.id, { provider: "topics", model: "topics:claude-sonnet-5-6" });
    const made = await request.post(`/api/boards/${board}/tasks`, { data: { text: "Rami vecchi delle addizionali", status: "in_progress" } });
    expect(made.ok(), await made.text()).toBe(true);
    const { id } = (await made.json()) as { id: string };
    undo.push(() => deleteTask(request, board, id));
    await holdDispatchReconcile(request, 180_000);
    expect((await request.post(`/api/test/tasks/${id}/bind-topic`, { data: { topicId: topic.id, dispatchState: "working" } })).ok()).toBe(true);
    const { sessionKey } = (await (await request.get(`${E2E_BASE}/api/topics/${topic.id}`)).json()).topic as { sessionKey: string };

    // The agent asks at work, through its own tool.
    const turn = await request.post(`${E2E_BASE}/api/chat`, { data: { sessionKey, messages: [{ role: "user", content: "SCEN:panel pulisci i rami" }] } });
    expect(turn.ok(), `${turn.status()}`).toBe(true);
    await turn.text();
    const task = async () => (await (await request.get(`/api/boards/${board}/tasks/${id}`)).json()) as { task: { status: string; openQuestions?: unknown[] } };
    await expect.poll(async () => (await task()).task.openQuestions?.length ?? 0, { timeout: 60_000 }).toBe(1);
    const delivered = await request.patch(`/api/boards/${board}/tasks/${id}`, { data: { status: "review" } });
    expect(delivered.ok(), await delivered.text()).toBe(true);

    const posts: string[] = [];
    page.on("request", (r) => { if (r.method() !== "GET" && /\/api\/(boards|all-boards)\//.test(r.url())) posts.push(`${r.method()} ${new URL(r.url()).pathname} ${r.postData() ?? ""}`); });
    const heard = () => fake!.requests.flatMap((r) => r.messages.filter((m) => m.role === "user" && JSON.stringify(m.content).includes(YES)).map(() => r));
    await resetPaneStore(request, []);
    await page.goto(`/task/${id}`);
    const drawer = page.getByTestId("task-detail-drawer");
    const ask = drawer.getByTestId("task-ask-box");
    await expect(ask).toContainText(ASKED.question, { timeout: 30_000 });
    await expect(drawer.getByTestId("cannot-undo")).toBeVisible();
    // Under a question about something else the delivery's buttons say what they decide.
    await expect(drawer.getByTestId("task-delivery-aside")).toBeVisible();
    await expect(drawer.getByTestId("task-approve")).not.toHaveClass(/bg-emerald/);
    await ask.getByRole("button", { name: new RegExp(YES) }).click();

    await expect.poll(() => heard().length, { timeout: 60_000, message: "the agent was given the choice" }).toBeGreaterThan(0);
    await expect.poll(async () => (await task()).task.openQuestions?.length ?? 0, { timeout: 30_000 }).toBe(0);
    await expect(ask).toHaveCount(0);
    // Once: one request of the page, and one user message with the choice in what the model was given last.
    const answers = posts.filter((p) => p.includes(YES));
    expect(answers, posts.join("\n")).toHaveLength(1);
    expect(answers[0]).toContain(`/tasks/${id}/answers`);
    const last = fake!.requests.at(-1)!;
    expect(last.messages.filter((m) => m.role === "user" && JSON.stringify(m.content).includes(YES))).toHaveLength(1);
    // Nothing for the delivery: no review, no landing, and the card is not closed.
    expect(posts.filter((p) => /\/(review|land)\b/.test(p.split(" ")[1]!)), posts.join("\n")).toEqual([]);
    expect((await task()).task.status).not.toBe("done");

    // An approval asked WITH a button of its own: «Approva» is not filled, and nothing says it does not answer.
    const asking = await request.post(`/api/boards/${board}/tasks`, { data: { text: "Testo della home", status: "in_progress" } });
    const approval = ((await asking.json()) as { id: string }).id;
    undo.push(() => deleteTask(request, board, approval));
    const declared = await request.patch(`/api/boards/${board}/tasks/${approval}`, {
      data: { status: "review", humanAsk: "Approvi?", humanAskClass: "public", humanAskShort: "Approvi il testo?", humanAskYes: "Va online.", humanAskOptions: ["Landa su main", "Cosa cambiare"] },
    });
    expect(declared.ok(), await declared.text()).toBe(true);
    await page.goto(`/task/${approval}`);
    await expect(ask.getByRole("button", { name: /Cosa cambiare/ })).toBeVisible({ timeout: 30_000 });
    await expect(drawer.getByTestId("task-approve")).not.toHaveClass(/bg-emerald/);
    await expect(drawer.getByTestId("task-delivery-aside")).toHaveCount(0);
    for (const [width, height] of [[1440, 900], [390, 844]] as const) {
      await page.setViewportSize({ width, height });
      await page.goto(`/task/${approval}`);
      await expect(drawer.getByTestId("task-approve")).not.toHaveClass(/bg-emerald/, { timeout: 30_000 });
      await page.screenshot({ path: test.info().outputPath(`drawer-approval-${width}.png`) });
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    // With no question, «Approva» is green again.
    const plain = await request.post(`/api/boards/${board}/tasks`, { data: { text: "Pagina dei prezzi", status: "in_progress" } });
    const other = ((await plain.json()) as { id: string }).id;
    undo.push(() => deleteTask(request, board, other));
    expect((await request.patch(`/api/boards/${board}/tasks/${other}`, { data: { status: "review" } })).ok()).toBe(true);
    await page.goto(`/task/${other}`);
    await expect(drawer.getByTestId("task-approve")).toHaveClass(/bg-emerald/, { timeout: 30_000 });
    await expect(drawer.getByTestId("task-delivery-aside")).toHaveCount(0);
  } finally {
    for (const step of undo.reverse()) await step();
  }
});
