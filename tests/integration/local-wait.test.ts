/**
 * `wait_for_local` end to end on the server side: the tool declares the wait
 * through the REAL task routes, the chat's turn ends, the fact happens, and the
 * chat gets ONE message through the REAL chat route. The fake provider counts
 * the requests the model would receive.
 *
 * @covers LOCALWAIT-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { createTestAppContext, setupTestDataDir, testTmpDir } from "./helpers";
import type { AIProvider, StreamHandler } from "../../server/providers/types";
import type { Topic } from "../../server/types";

const ROOT = testTmpDir("local-wait");
setupTestDataDir(join(ROOT, "data"));
mkdirSync(ROOT, { recursive: true });

const { createChatRouter } = await import("../../server/routes/chat");
const { createTasksRouter } = await import("../../server/routes/tasks");
const { createLocalWaits } = await import("../../server/local-waits/service");
const { chatWake } = await import("../../server/mail/waits/chat-wake");
const { callWaitForLocal, callCancelLocalWait } = await import("../../server/mcp/local-wait-tools");
const { registerProvider, removeProvider } = await import("../../server/providers");

registerProvider({ type: "openai", apiKey: "" } as never);
afterAll(async () => {
  try { removeProvider("openai"); } catch { /* already gone */ }
  const { closeDatabase } = await import("../../scripts/lib/db/db");
  closeDatabase();
});

async function makeBench() {
  const ctx = await createTestAppContext();
  (ctx as { broadcastToTopicSubscribers: unknown }).broadcastToTopicSubscribers = () => {};
  const handlers: StreamHandler[] = [];
  let modelRequests = 0;
  const provider = {
    name: "fake-stream", capabilities: new Set(["streaming"]), contextStrategy: "history-aware",
    get connected() { return true; },
    registerStreamHandler: (_sk: string, _rid: string | undefined, h: StreamHandler) => { handlers.push(h); },
    unregisterStreamHandler: () => {},
    sendChat: () => { modelRequests++; return new Promise<{ runId?: string }>(() => {}); },
    defaultModel: () => "fake-model", abort: async () => {}, start: () => {}, stop: () => {},
    complete: async () => { modelRequests++; return { content: "" }; },
  } as unknown as AIProvider;
  const chat = createChatRouter(ctx, {
    resolveProvider: () => provider,
    detectLocalhostAutoNav: () => {}, bindTopicToProject: () => {}, resolveProjectRef: () => null, getProjectIdForTopic: () => null,
    getWorkspaceProjects: () => [], autoBindProject: () => {}, watchSessionForSubagents: () => {}, updateUnreadCount: () => {},
    browserNavigatedTopics: new Set<string>(), WORKSPACE_DIR: join(ROOT, "ws"),
    goalLoop: { useRoute() {}, stopWaiting() {}, resumeAfterBoot: async () => {}, onTurnEnd: async () => "seen" },
  } as never);
  let clock = Date.parse("2026-12-26T10:00:00Z");
  const wake = chatWake({ db: ctx.db, route: chat,isBusy: (sk) => ctx.activeStreams.has(sk), chatOpen: () => true, pollMs: 20 });
  const waits = createLocalWaits({ db: ctx.db, now: () => new Date(clock), chatOpen: () => true, wakeChat: wake });
  const tasks = createTasksRouter(ctx, undefined, { localWaits: () => waits } as never);
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input as string, init);
    const url = new URL(req.url);
    return (await tasks(req, url, url.pathname, req.method)) ?? new Response("no route", { status: 404 });
  }) as typeof fetch;
  return { ctx, chat, handlers, waits, fetchImpl, requests: () => modelRequests, tick: (ms: number) => { clock += ms; } };
}

let bench: Awaited<ReturnType<typeof makeBench>>;
beforeAll(async () => { bench = await makeBench(); });

let seq = 0;
function newTopic(): Topic {
  const name = `wait-${++seq}`;
  const topic = {
    id: `t-${name}`, name, slug: name, parentId: null, links: [], sessionKey: `topic:${name}`, color: "#5865f2", icon: "MessageSquare",
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), archived: false, provider: "openai",
  } as Topic;
  bench.ctx.saveSingleTopic(topic);
  return topic;
}

const argsOf = (topic: Topic) => ({ sessionKey: topic.sessionKey, baseUrl: "http://topics.test", token: "" }) as never;
const messages = (topic: Topic) => bench.ctx.db
  .query("SELECT role, content FROM messages WHERE session_key = ? ORDER BY sort_order, rowid").all(topic.sessionKey) as Array<{ role: string; content: string }>;

async function until(ok: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error("until: condition not met");
    await Bun.sleep(20);
  }
}
async function finishTurn(): Promise<void> {
  const h = bench.handlers[bench.handlers.length - 1]!;
  h.onTextDelta("ok", "ok");
  h.onDone();
}
/** The turn the person opened, in which the agent declares the wait and then ends. */
async function declareInATurn(topic: Topic, toolArgs: Record<string, unknown>): Promise<string> {
  const url = new URL("http://topics.test/api/chat");
  const req = new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionKey: topic.sessionKey, messages: [{ role: "user", content: "wait for it" }] }) });
  const res = (await bench.chat(req, url, url.pathname, "POST")) as Response;
  expect(res.status).toBe(200);
  void res.body?.cancel().catch(() => {});
  await until(() => bench.handlers.length > 0 && bench.ctx.activeStreams.has(topic.sessionKey));
  const said = await callWaitForLocal(argsOf(topic), toolArgs, bench.fetchImpl);
  await finishTurn();
  await until(() => !bench.ctx.activeStreams.has(topic.sessionKey));
  return said;
}
/** Rounds of the watcher; the turn a wake opens is closed as the model would. */
async function rounds(topic: Topic, n = 3): Promise<void> {
  for (let i = 0; i < n; i++) {
    const before = bench.handlers.length;
    await bench.waits.sweep();
    let over = false;
    void bench.waits.idle().then(() => { over = true; });
    await until(() => over || bench.handlers.length > before);
    if (bench.handlers.length > before) await finishTurn();
    await bench.waits.idle();
    await until(() => !bench.ctx.activeStreams.has(topic.sessionKey));
  }
}

describe("wait_for_local", () => {
  test("a file that appears after the turn wakes the chat once, with no model request while waiting", async () => {
    const topic = newTopic();
    const file = join(ROOT, "result.txt");
    const said = await declareInATurn(topic, { path: file, expires_in_minutes: 60 });
    expect(said).toContain("End your turn now");
    const requests = bench.requests();
    await rounds(topic, 5);
    expect(bench.requests()).toBe(requests);
    expect(messages(topic)).toHaveLength(2);

    writeFileSync(file, "done");
    await rounds(topic);
    expect(bench.requests()).toBe(requests + 1);
    const wakes = messages(topic).slice(2).filter((m) => m.role === "user");
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.content).toContain(file);
    expect(wakes[0]!.content).toContain("the file exists");
  });

  test("a process that finishes wakes the chat once", async () => {
    const topic = newTopic();
    const child = Bun.spawn(["cat"], { stdin: "pipe", stdout: "ignore" });
    try {
      await declareInATurn(topic, { pid: child.pid, expires_in_minutes: 60 });
      const requests = bench.requests();
      await rounds(topic);
      expect(bench.requests()).toBe(requests);
      child.stdin.end();
      await child.exited;
      await rounds(topic);
      expect(bench.requests()).toBe(requests + 1);
      const wakes = messages(topic).slice(2).filter((m) => m.role === "user");
      expect(wakes).toHaveLength(1);
      expect(wakes[0]!.content).toContain("the process has finished");
    } finally { child.kill(); }
  });

  test("the deadline wakes once, with the last state seen", async () => {
    const topic = newTopic();
    const file = join(ROOT, "never.txt");
    writeFileSync(file, "nothing yet");
    await declareInATurn(topic, { path: file, contains: "PASS", expires_in_minutes: 5 });
    const requests = bench.requests();
    await rounds(topic);
    expect(bench.requests()).toBe(requests);
    bench.tick(6 * 60_000);
    await rounds(topic);
    expect(bench.requests()).toBe(requests + 1);
    const wakes = messages(topic).slice(2).filter((m) => m.role === "user");
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.content).toContain("deadline");
    expect(wakes[0]!.content).toContain("exists, without the text");
  });

  test("a cancelled wait never wakes, and the screens stop listing it", async () => {
    const topic = newTopic();
    const file = join(ROOT, "cancelled.txt");
    await declareInATurn(topic, { path: file, expires_in_minutes: 60 });
    const listed = async () => (await (await bench.fetchImpl(`http://topics.test/api/local-waits?session_key=${encodeURIComponent(topic.sessionKey)}`)).json()) as { waits: Array<{ id: string; target: string }> };
    const [wait] = (await listed()).waits;
    expect(wait!.target).toBe(file);
    expect(await callCancelLocalWait(argsOf(topic), { wait_id: wait!.id }, bench.fetchImpl)).toContain("cancelled");
    expect((await listed()).waits).toEqual([]);
    const requests = bench.requests();
    writeFileSync(file, "late");
    await rounds(topic);
    expect(bench.requests()).toBe(requests);
    expect(messages(topic)).toHaveLength(2);
  });
});
