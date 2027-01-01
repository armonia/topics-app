/**
 * AN AGENT THAT ASKS WHILE IT WORKS, for real: the dispatcher starts the card, the native runtime runs its turns and
 * its own `ask_open_question` puts the questions on the card. Only the model is scripted (`fake-anthropic-api.ts`), and
 * each of its rounds waits for the test to let it go on.
 */
import { expect, type APIRequestContext } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { createTopic, deleteTask, deleteTopic } from "./api-fixtures";
import { boardIdFor, ensureBoardProject } from "./board-project";
import { installFakeAnthropic, startFakeAnthropic, type FakeRound } from "./fake-anthropic-api";
import { canonicalTmpDir, removeTmpDir } from "./file-project";
import { E2E_HOME } from "./test-server";

const MODEL = "topics:claude-sonnet-5-6";
/** The longest a round waits for the test. */
const HOLD_MS = 150_000;

export interface AskedOption { label: string; description?: string; recommended?: boolean }
export interface AskedQuestion { question: string; class: string; options: AskedOption[] }
interface Read {
  task: { status: string; dispatchState: string | null; assignedTopicId: string | null; openQuestions?: { id: string }[]; owedAnswers?: { answer: string }[] };
  comments: { author: string; kind: string; content: string }[];
}

export interface AskingAgent {
  id: string;
  board: string;
  /** Lets the agent finish the round it is in: it asks its next question, or ends its turn. */
  goOn: () => Promise<void>;
  /** What the model was given at its latest round: the thread as the agent reads it. */
  heard: () => string;
  rounds: () => number;
  read: () => Promise<Read>;
  withdraw: () => Promise<void>;
  /** A second card of the same project, at work and with nothing to ask. */
  quiet: string;
  /** A finished card of the same project. */
  finished: string;
  dispose: () => Promise<void>;
}

export async function startAskingAgent(request: APIRequestContext, text: string, questions: readonly AskedQuestion[]): Promise<AskingAgent> {
  const undo: Array<() => Promise<unknown> | unknown> = [];
  const dispose = async () => { for (const step of undo.splice(0).reverse()) await step(); };
  const ok = async (res: Awaited<ReturnType<APIRequestContext["post"]>>, what: string) => { expect(res.ok(), `${what}: ${res.status()} ${await res.text()}`).toBe(true); return res; };
  try {
    const waits = { holdMs: HOLD_MS, releasable: "hold" } as const;
    const script: FakeRound[] = [
      { ...waits, text: "Guardo la pagina." },
      ...questions.map((input): FakeRound => ({ ...waits, tools: [{ name: "ask_open_question", input: { ...input } }] })),
      { ...waits, text: "Intanto vado avanti con la mia scelta." },
      { text: "Ricevuto, riprendo." },
    ];
    // The first round is a tool round too, or the turn would end on it.
    script[0]!.tools = [{ name: "list_tasks", input: {} }];
    const fake = await startFakeAnthropic({ ask: script });
    undo.push(() => fake.close());
    undo.push(installFakeAnthropic(E2E_HOME, fake.baseUrl));
    const root = canonicalTmpDir("e2e-asking-agent");
    undo.push(() => removeTmpDir(root));
    const path = `${root}/sito`;
    mkdirSync(path, { recursive: true });
    writeFileSync(`${path}/package.json`, JSON.stringify({ name: "sito" }));
    await ok(await request.post("/api/test/native-runtime", { data: { on: true, workspace: root } }), "native runtime");
    undo.push(() => request.post("/api/test/native-runtime", { data: { on: false } }));
    const project = await createTopic(request, "sito", { projectPath: path });
    undo.push(() => deleteTopic(request, project.id));
    const board = boardIdFor(path);
    await ensureBoardProject(request, board);
    await ok(await request.patch(`/api/boards/${board}/settings`, { data: { autoDispatch: true, dispatchUseWorktree: false } }), "dispatch on");
    undo.push(() => request.patch(`/api/boards/${board}/settings`, { data: { autoDispatch: false } }));
    // The quiet card is bound by hand: the reconcile would take it back after two sweeps.
    await request.post("/api/test/dispatch-hold", { data: { ms: 10 * 60_000 } });
    undo.push(() => request.post("/api/test/dispatch-hold", { data: { ms: 0 } }));

    const add = async (data: Record<string, unknown>) => {
      const { id } = (await (await ok(await request.post(`/api/boards/${board}/tasks`, { data }), String(data.text))).json()) as { id: string };
      undo.push(() => deleteTask(request, board, id));
      return id;
    };
    const finished = await add({ text: "Tabella dei prezzi", status: "backlog" });
    await ok(await request.patch(`/api/boards/${board}/tasks/${finished}`, { data: { status: "review" } }), "finished");
    const quiet = await add({ text: "Pulire i log", status: "backlog" });
    const other = await createTopic(request, "Agente Pulire i log", { projectPath: path });
    undo.push(() => deleteTopic(request, other.id));
    await ok(await request.patch(`/api/boards/${board}/tasks/${quiet}`, { data: { status: "in_progress" } }), "quiet at work");
    await ok(await request.post(`/api/test/tasks/${quiet}/bind-topic`, { data: { topicId: other.id, dispatchState: "working" } }), "quiet bound");

    const id = await add({ text, description: "Scegli i colori della pagina. SCEN:ask", status: "todo", model: MODEL });
    const read = async () => (await (await request.get(`/api/boards/${board}/tasks/${id}`)).json()) as Read;
    const asked = () => fake.requests.filter((r) => r.scen === "ask");
    // The first launch of a server waits for the discovery of its providers, one retry of the queue at a time.
    await expect.poll(() => asked().length, { timeout: 150_000, message: "the dispatcher started the card's turn" }).toBeGreaterThan(0);
    const topic = (await read()).task.assignedTopicId!;
    undo.push(() => deleteTopic(request, topic));
    return {
      id, board, quiet, finished, read, dispose,
      rounds: () => asked().length,
      heard: () => JSON.stringify(asked().at(-1)?.messages.at(-1) ?? null),
      goOn: async () => {
        const before = asked().length;
        await expect(async () => {
          const { dispatchState } = (await read()).task;
          // Looked at before releasing, in one tick: a release too many would let the NEXT round go as well.
          if (asked().length > before || dispatchState !== "working") return;
          fake.release("ask");
          throw new Error("the round has not ended yet");
        }).toPass({ timeout: 30_000, intervals: [100] });
        // A tool the server refused is a broken scene, not a card that asks nothing.
        const last = JSON.stringify(asked().at(-1)?.messages.at(-1) ?? null);
        expect(last, "the agent's tool was refused").not.toMatch(/"is_error":true|error/i);
      },
      withdraw: async () => {
        const q = (await read()).task.openQuestions![0]!.id;
        await ok(await request.delete(`/api/sessions/${encodeURIComponent(`topic:${topic.slice(0, 8)}`)}/open-questions/${q}`), "withdrawn");
      },
    };
  } catch (err) { await dispose(); throw err; }
}
