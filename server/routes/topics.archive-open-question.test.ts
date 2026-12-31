/**
 * ARCHIVING A CHAT WITH A QUESTION ON SCREEN ENDS ITS TURN, NOT THE QUESTION.
 *
 * Found on 26/12: three pooled turn hosts, hours old, each holding a turn parked
 * on `ask_user_question` in a chat already archived. The pool ends a host only
 * when it holds no session, so each kept its release folder alive for ever.
 *
 * Real pieces: the AI broker daemon (isolated socket and store), the real turn
 * host in its pool, the real `POST /api/chat`, `DELETE /api/topics/:id`, bulk archive, attempt reap, the
 * ask and Topics-tool routes over HTTP. Only the model is fake.
 *
 * @covers ASK-15
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { stopOwnAiBridges, testBridgeSocket } from "../../scripts/stray-ai-bridges";
import { startFakeAnthropic, installFakeAnthropic, type FakeAnthropic } from "../../tests/e2e/helpers/fake-anthropic-api";
import { gitIsolationEnv } from "../../tests/setup/git-isolation";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import type { AppContext, RouteHandler, Topic } from "../types";

const POOL_IDLE_MS = 1_500;
const ROOT = testTmpDir("archive-open-question");
const SOCK = testBridgeSocket("archive-ask");
const envKeys = ["TOPICS_AI_BRIDGE_SOCKET", "TOPICS_DATA_DIR", "TOPICS_AI_BRIDGE", "TOPICS_AI_BRIDGE_POOL_IDLE_MS", "TOPICS_HOME", "PORT", "NO_TLS", "HOME", "TOPICS_CREDENTIALS_KEYCHAIN", "TOPICS_NATIVE_DETACHED", "ANTHROPIC_BASE_URL", "TOPICS_TURN_HOST_BIN"] as const;
const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
const brokerDir = mkdtempSync(join(tmpdir(), "archive-ask-broker-"));
const home = mkdtempSync(join(tmpdir(), "archive-ask-home-"));
const ws = mkdtempSync(join(tmpdir(), "archive-ask-ws-"));
process.env.TOPICS_AI_BRIDGE_SOCKET = SOCK;
process.env.TOPICS_DATA_DIR = brokerDir;
process.env.TOPICS_AI_BRIDGE = "1";
process.env.TOPICS_AI_BRIDGE_POOL_IDLE_MS = String(POOL_IDLE_MS);
process.env.TOPICS_HOME = join(home, ".topics");
process.env.NO_TLS = "1";
process.env.HOME = home;
process.env.TOPICS_CREDENTIALS_KEYCHAIN = "0";
delete process.env.TOPICS_NATIVE_DETACHED;
delete process.env.ANTHROPIC_BASE_URL;

// A throwaway checkout (the scheduled review) has no built turn host: use the main checkout's.
const { turnHostBinary } = await import("../providers/native/turn-host-binary");
const ownHost = turnHostBinary();
if (!existsSync(ownHost)) {
  const tree = join(import.meta.dir, "../..");
  const common = Bun.spawnSync(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: tree, env: gitIsolationEnv(process.env) });
  const built = join(dirname(common.stdout.toString().trim()), relative(tree, ownHost));
  if (existsSync(built)) process.env.TOPICS_TURN_HOST_BIN = built;
}

const { __resetAiBridgeClientForTests, getAiBridgeClient } = await import("../../scripts/lib/bridge/ai-bridge-client");
const { brokerIdFor } = await import("../providers/native/detached-turn");
const { createChatRouter } = await import("./chat");
const { createTopicsRouter } = await import("./topics");
const { createPermissionRouter } = await import("./permission");
const { createMcpRouter } = await import("./mcp");
const { registerProvider, removeProvider } = await import("../providers");
const { daemonStateFile } = await import("../../scripts/lib/state/daemon-state");
const { hasPendingAsk } = await import("../lib/ask-user-bridge");
const { answerRoutedAsk, pendingRoutedAsk, _resetRoutedAsks } = await import("../services/board-ask-routing");
const { createTaskService } = await import("../services/tasks");
const { callAskUserQuestion } = await import("../mcp/human-prompt-tools");
const { createTasksReap } = await import("./tasks-reap");
const { closeAskedTurn } = await import("../lib/close-asked-turn");

const QUESTION = "Which colour should the button be?";
const ASK = { name: "ask_user_question", input: { questions: [{ question: QUESTION, header: "colour", class: "decision", options: [{ label: "Blue" }, { label: "Red" }] }] } };

let ctx: AppContext;
let fake: FakeAnthropic;
let undoFake: () => void;
let server: ReturnType<typeof Bun.serve>;
let provider: ReturnType<typeof registerProvider>;
let topicsRouter: RouteHandler;

beforeAll(async () => {
  setupTestDataDir(join(ROOT, "data"));
  ctx = await createTestAppContext();
  (ctx as { broadcastToAll: (m: unknown) => void }).broadcastToAll = () => {};
  (ctx as { broadcastToTopicSubscribers: (id: string, m: unknown) => void }).broadcastToTopicSubscribers = () => {};
  fake = await startFakeAnthropic({
    review: [{ tools: [ASK] }, { text: "Went on." }],
    card: [{ tools: [ASK] }, { text: "Went on." }],
    bulk: [{ tools: [ASK] }, { text: "Went on." }],
    reap: [{ tools: [ASK] }, { text: "Went on." }],
    plain: [{ text: "No question here." }],
  });
  undoFake = installFakeAnthropic(home, fake.baseUrl);
  topicsRouter = createTopicsRouter(ctx);
  const routers = [createMcpRouter(ctx), createPermissionRouter(ctx, {}), topicsRouter];
  server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      for (const router of routers) {
        const res = await router(req, url, url.pathname, req.method);
        if (res) return res;
      }
      return new Response("not found", { status: 404 });
    },
  });
  process.env.PORT = String(server.port);
  mkdirSync(process.env.TOPICS_HOME!, { recursive: true });
  writeFileSync(daemonStateFile(), JSON.stringify({ pid: process.pid, port: server.port, token: "a".repeat(64), startedAt: new Date().toISOString() }));
  provider = registerProvider({ type: "native", defaultWorkspace: ws, model: "claude-sonnet-5-5" });
});

afterAll(async () => {
  provider.stop?.();
  removeProvider(provider.name);
  __resetAiBridgeClientForTests();
  await stopOwnAiBridges();
  server?.stop(true);
  undoFake?.();
  await fake?.close();
  _resetRoutedAsks();
  for (const d of [brokerDir, home, ws]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* gone */ } }
  for (const key of envKeys) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
  cleanupTestDataDir(ROOT);
});

const until = async (pred: () => boolean | Promise<boolean>, ms = 20_000, what = "condition") => {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};

const processAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const brokerSession = async (sk: string) => (await getAiBridgeClient().list()).find((x) => x.id === brokerIdFor(sk));

function topic(tid: string, projectPath = ws): string {
  const now = new Date().toISOString();
  ctx.saveSingleTopic({ id: tid, name: tid, slug: tid, parentId: null, links: [], sessionKey: `topic:${tid}`, color: "#aabbcc", icon: "chat", createdAt: now, updatedAt: now, archived: false, provider: provider.name, projectPath } as Topic);
  return `topic:${tid}`;
}

const request = (method: string, path: string, body?: unknown): [Request, URL, string, string] => {
  const url = new URL(`http://topics.test${path}`);
  return [new Request(url, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), url, url.pathname, method];
};

async function send(sk: string, scen: string): Promise<void> {
  const chat = createChatRouter(ctx, {
    resolveProvider: () => provider, resolveProviderByName: () => provider,
    detectLocalhostAutoNav: () => {}, bindTopicToProject: () => {}, resolveProjectRef: () => null, getProjectIdForTopic: () => null,
    getWorkspaceProjects: () => [], autoBindProject: () => {}, watchSessionForSubagents: () => {}, updateUnreadCount: () => {},
    browserNavigatedTopics: new Set<string>(), WORKSPACE_DIR: ws,
  } as never);
  const res = (await chat(...request("POST", "/api/chat", { sessionKey: sk, messages: [{ role: "user", content: `SCEN:${scen}` }] })))!;
  await new Response(res.body).text().catch(() => "");
}

const questionCall = (sk: string) => {
  for (const m of ctx.loadLocalMessages(sk)) {
    const call = (m.blocks ?? []).flatMap((b) => (b.kind === "tool" && b.toolCall.name === "ask_user_question" ? [b.toolCall] : []))[0];
    if (call) return call;
  }
  return undefined;
};

const archiveOne = async (sk: string) =>
  (await topicsRouter(...request("DELETE", `/api/topics/${sk.slice("topic:".length)}`)))!;

/** Ask, wait for the question to be on screen, archive the chat. Returns the pid of the pooled host that held the turn. */
async function askThenArchive(sk: string, scen: string, archive: (sk: string) => Promise<Response | void> = archiveOne): Promise<number> {
  const drained = send(sk, scen);
  await until(() => hasPendingAsk(sk) && questionCall(sk)?.status === "waiting_for_input", 20_000, "the question on screen");
  const held = await brokerSession(sk);
  expect(held?.alive).toBe(true);
  expect(processAlive(held!.pid)).toBe(true);
  const archived = await archive(sk);
  if (archived) expect(archived.status).toBe(200);
  await until(() => !ctx.activeStreams.has(sk), 10_000, "the turn closed");
  await drained;
  return held!.pid;
}

/** The turn is over, its host gone, nobody answered, and the question is still open on its row. */
async function expectTurnEndedQuestionOpen(sk: string, scen: string, pid: number): Promise<void> {
  await until(async () => !(await brokerSession(sk))?.alive, 10_000, "the broker session over");
  await until(() => !processAlive(pid), POOL_IDLE_MS + 10_000, "the pooled host exited");
  expect(fake.requests.filter((r) => r.scen === scen)).toHaveLength(1);
  expect(hasPendingAsk(sk)).toBe(false);
  expect(questionCall(sk)?.status).toBe("waiting_for_input");
  expect(questionCall(sk)?.askerGone).toBe(true);
}

describe("archiving a chat whose native turn waits on a question", () => {
  test("the turn ends, the pooled host exits after its idle time, the question stays answerable from the chat", async () => {
    const sk = topic("askrev01");
    const pid = await askThenArchive(sk, "review");
    // Nobody answered for the person, and the model was not asked to go on.
    await expectTurnEndedQuestionOpen(sk, "review", pid);
    const call = questionCall(sk)!;
    // The person answers from the panel of the archived chat: it goes on as a message.
    const answered = (await topicsRouter(...request("POST", "/api/chat/tool-response", { sessionKey: sk, toolCallId: call.id, response: { kind: "questions", answers: { [QUESTION]: "Blue" } } })))!;
    expect(await answered.json()).toMatchObject({ ok: true, deliveredAs: "message" });
  }, 90_000);

  test("on a card's chat the question stays in the thread, and a reply there is not swallowed by the closed turn", async () => {
    const tid = "askcard1";
    const sk = topic(tid);
    const tasks = createTaskService(ctx.db);
    const task = tasks.create({ projectId: "p1", text: "Pick a colour", status: "in_progress" } as never);
    ctx.db.run("UPDATE tasks SET assigned_topic_id = ? WHERE id = ?", [tid, task.id]);
    await askThenArchive(sk, "card");
    const thread = tasks.get(task.id, { projectId: "p1" })!.comments;
    const asked = thread.find((c) => c.content.includes(QUESTION))!;
    expect(asked).toBeDefined();
    expect(thread.some((c) => c.content.includes("non aspetta"))).toBe(false); // allow-italian: the superseded line
    // The reply must not go into the dead rendez-vous: `delivered:false` lets the
    // comment route treat it as an ordinary comment, which reaches the card.
    let handedToTurn = 0;
    const open = pendingRoutedAsk(task.id);
    expect(open?.askId).toBe(asked.id);
    const outcome = answerRoutedAsk({ db: ctx.db, comment: () => null, deliver: () => { handedToTurn++; return true; } }, task.id, "Blue", { askId: asked.id });
    expect(outcome).toEqual({ delivered: false });
    expect(handedToTurn).toBe(0);
  }, 90_000);

  test("archiving a whole project ends the turn too", async () => {
    const project = join(ws, "bulk");
    const sk = topic("askbulk1", project);
    const pid = await askThenArchive(sk, "bulk", async () =>
      (await topicsRouter(...request("POST", "/api/topics/bulk-archive", { projectPath: project, archived: true })))!);
    await expectTurnEndedQuestionOpen(sk, "bulk", pid);
  }, 90_000);

  test("discarding a losing attempt ends its turn too", async () => {
    const sk = topic("askreap1");
    const { reapAttemptWorkspace } = createTasksReap({
      ctx,
      opts: { closeAskedTurn: (key: string, reason: string) => closeAskedTurn({ ctx, abortRoute: topicsRouter }, key, reason) },
      broadcastToAll: () => {},
    } as never);
    const pid = await askThenArchive(sk, "reap", () => reapAttemptWorkspace({ taskId: "t-reap", topicId: "askreap1" } as never));
    expect(ctx.getTopicById("askreap1")?.archived).toBe(true);
    await expectTurnEndedQuestionOpen(sk, "reap", pid);
  }, 90_000);

  test("a chat with no question archives as before", async () => {
    const sk = topic("noask001");
    await send(sk, "plain");
    const res = (await topicsRouter(...request("DELETE", "/api/topics/noask001")))!;
    expect(res.status).toBe(200);
    expect(ctx.getTopicById("noask001")?.archived).toBe(true);
    expect(ctx.loadLocalMessages(sk).at(-1)?.content).toBe("No question here.");
    expect(ctx.loadLocalMessages(sk).at(-1)?.endReason).not.toBe("stopped");
  }, 60_000);
});

describe("the server-side wait of a native turn's question", () => {
  test("a cancel that outruns the stop is held until the stop arrives", async () => {
    const stop = new AbortController();
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ cancelled: true, reason: "ask_user_question: turn aborted" }), { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
    const args = { baseUrl: "http://topics.test", sessionKey: "topic:racing", topicsHome: process.env.TOPICS_HOME!, turnSignal: stop.signal };
    let settled = false;
    const call = callAskUserQuestion(args, ASK.input, fetchImpl).finally(() => { settled = true; });
    call.catch(() => {});
    await new Promise((r) => setTimeout(r, 100));
    expect(settled).toBe(false);
    stop.abort();
    await expect(call).rejects.toThrow("turn aborted");
  });

  test("asks no further leg once the turn that asked has hung up", async () => {
    const stop = new AbortController();
    let legs = 0;
    const fetchImpl = (async () => {
      legs++;
      stop.abort();
      return new Response(JSON.stringify({ pending: true }), { headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const args = { baseUrl: "http://topics.test", sessionKey: "topic:gone", topicsHome: process.env.TOPICS_HOME!, turnSignal: stop.signal };
    await expect(callAskUserQuestion(args, ASK.input, fetchImpl, { maxLegs: 5 })).rejects.toThrow("stopped while waiting");
    expect(legs).toBe(1);
  });
});
