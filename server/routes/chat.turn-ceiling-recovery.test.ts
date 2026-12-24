/**
 * NOTHING IN LINE UNDER THE MACHINE CEILING IS LOST, through the real chat
 * route: a wake is not settled before its turn goes, it outlives a chat that is
 * busy when its place comes and a restart, and an agent's message held for the
 * machine is on disk until it is sent. @covers TURN-CEILING-01
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { createChatRouter } from "./chat";
import { heldTurnFile } from "../boot/turn-ceiling-wiring";
import { _forgetHeldTurns, restoreHeldTurns, setHeldTurnStore } from "../lib/turn-ceiling-door";
import { deliverProcessExit } from "../lib/process-exit-wake";
import { chatWake } from "../mail/waits/chat-wake";
import { createSubagentWake } from "../services/subagent-wake";
import { createTurnCeiling, setSharedTurnCeiling, turnCeilingDefaults, type TurnCeiling } from "../services/turn-ceiling";
import type { AIProvider, StreamHandler } from "../providers/types";
import type { AppContext, Topic } from "../types";

const ROOT = testTmpDir("chat-turn-ceiling-recovery");
let ctx: AppContext;
let chat: ReturnType<typeof createChatRouter>;
let ceiling: TurnCeiling;
let busyElsewhere: string[] = [];
const open = new Map<string, StreamHandler>();

beforeAll(async () => {
  setupTestDataDir(`${ROOT}/data`);
  ctx = await createTestAppContext();
  (ctx as { broadcastToAll: (m: unknown) => void }).broadcastToAll = () => {};
  (ctx as { broadcastToTopicSubscribers: (id: string, m: unknown) => void }).broadcastToTopicSubscribers = () => {};
  const provider = {
    name: "topics",
    capabilities: new Set(["streaming"]),
    contextStrategy: "history-aware",
    get connected() { return true; },
    registerStreamHandler: (sk: string, _rid: string | undefined, h: StreamHandler) => { open.set(sk, h); },
    unregisterStreamHandler: () => {},
    sendChat: () => new Promise<{ runId?: string }>(() => {}),
    defaultModel: () => "fake-model",
    abort: async () => {},
    start: () => {}, stop: () => {},
    complete: async () => ({ content: "" }),
  } as unknown as AIProvider;
  chat = createChatRouter(ctx, {
    resolveProvider: () => provider,
    detectLocalhostAutoNav: () => {}, bindTopicToProject: () => {}, resolveProjectRef: () => null,
    getProjectIdForTopic: () => null, getWorkspaceProjects: () => [], autoBindProject: () => {},
    watchSessionForSubagents: () => {}, updateUnreadCount: () => {},
    browserNavigatedTopics: new Set<string>(), WORKSPACE_DIR: `${ROOT}/ws`,
  } as never);
});

/** A full machine, as after a boot: nothing in memory. */
function freshCeiling(): TurnCeiling {
  ceiling?.stop();
  busyElsewhere = ["elsewhere"];
  ceiling = createTurnCeiling(
    { activeSessions: () => [...busyElsewhere, ...ctx.activeStreams.keys()], loadPerCore: () => null },
    { ...turnCeilingDefaults(12, {}), maxActive: 1, waveSize: 50, pollMs: 20 },
  );
  setSharedTurnCeiling(ceiling);
  return ceiling;
}
const room = () => { busyElsewhere = []; ceiling.pump(); };
beforeEach(() => { freshCeiling(); });

afterAll(async () => {
  ceiling.stop();
  setSharedTurnCeiling(null);
  setHeldTurnStore(null);
  for (const sk of [...open.keys()]) end(sk);
  await Bun.sleep(80);
  cleanupTestDataDir(ROOT);
});

function newChat(name: string): { sessionKey: string; topicId: string } {
  const now = new Date().toISOString();
  const sessionKey = `topic:${name}`;
  ctx.saveSingleTopic({
    id: `t-${name}`, name, slug: name, parentId: null, links: [], sessionKey, color: "#5865f2", icon: "MessageSquare",
    createdAt: now, updatedAt: now, archived: false, provider: "topics",
  } as Topic);
  return { sessionKey, topicId: `t-${name}` };
}

const until = async (done: () => boolean) => { for (let i = 0; i < 300 && !done(); i++) await Bun.sleep(20); expect(done()).toBe(true); };
function end(sessionKey: string): void {
  const h = open.get(sessionKey);
  open.delete(sessionKey);
  h?.onDone({ result: "", turnEnd: { end: "end_turn" } });
}
const said = (sessionKey: string, text: string) => ctx.loadLocalMessages(sessionKey).filter((m) => m.role === "user" && m.content.includes(text)).length;
const route = (req: Request, url: URL, pathname: string, method: string) => chat(req, url, pathname, method);

async function post(sessionKey: string, content: string, extra: Record<string, unknown> = {}): Promise<Response> {
  const url = new URL("http://topics.test/api/chat");
  return (await chat(new Request(url, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionKey, messages: [{ role: "user", content }], ...extra }),
  }), url, url.pathname, "POST"))!;
}
/** A person writes: it starts at once, and its stream is left to run. */
async function personWrites(sessionKey: string, content: string): Promise<void> {
  const resp = await post(sessionKey, content);
  expect(resp.status).toBe(200);
  void (async () => { const r = resp.body!.getReader(); while (!(await r.read()).done) { /* drain */ } })();
  await until(() => open.has(sessionKey));
}

function subagentWake(sessionKey: string) {
  const seen = { settled: false, rows: 0 };
  const wake = createSubagentWake({
    route, isBusy: (sk) => ctx.activeStreams.has(sk), canWake: () => "wake",
    debounceMs: 1, pollMs: 20, endGraceMs: 100,
  });
  wake.request({
    parentSessionKey: sessionKey,
    result: { agentId: `agent-${sessionKey}`, name: "child", turn: 1, status: "completed", partial: false, text: "CHILD-RESULT", model: null, agentType: null, durationMs: null, cwd: ROOT, branch: null },
    writeRow: () => { seen.rows++; },
    settle: () => { seen.settled = true; },
  });
  return seen;
}

describe("a wake in line under the machine ceiling", () => {
  test("its chat is busy when its place comes: the result still arrives, after that turn", async () => {
    const { sessionKey } = newChat("busy-wake");
    const seen = subagentWake(sessionKey);
    await until(() => ceiling.queued().includes(sessionKey));
    await personWrites(sessionKey, "a question of mine");
    room();
    await Bun.sleep(200);
    expect(seen.settled).toBe(false);
    end(sessionKey);
    await until(() => seen.settled);
    expect(said(sessionKey, "CHILD-RESULT")).toBe(1);
    end(sessionKey);
  });

  test("a restart finds it still owed: neither settled nor marked delivered", async () => {
    const { sessionKey } = newChat("restart-wake");
    const seen = subagentWake(sessionKey);
    const mail = chatWake({ route, isBusy: (sk) => ctx.activeStreams.has(sk), chatOpen: () => true, pollMs: 20 });
    const { sessionKey: mailKey } = newChat("restart-mail");
    let exit: string | undefined;
    const { sessionKey: exitKey, topicId: exitTopic } = newChat("restart-exit");
    void deliverProcessExit(
      { db: ctx.db, getTopicById: ctx.getTopicById, route, isBusy: (sk) => ctx.activeStreams.has(sk), ownedByRunningTask: () => false, pollMs: 20 },
      { topicId: exitTopic, processId: "p1", exitCode: 0, label: "build", lines: ["done"] } as never,
    ).then((outcome) => { exit = outcome; });
    expect(await mail({ id: "w1", ownerId: mailKey, wakeText: "MAIL-CAME" })).toBe("retry");
    await until(() => [sessionKey, mailKey, exitKey].every((sk) => ceiling.queued().includes(sk)));
    await Bun.sleep(100);
    expect({ settled: seen.settled, exit, sent: said(sessionKey, "CHILD-RESULT") + said(mailKey, "MAIL-CAME") + said(exitKey, "build") })
      .toEqual({ settled: false, exit: undefined, sent: 0 });
    // The card is in the chat while the turn waits.
    expect(seen.rows).toBe(1);
  });
});

describe("an agent's message held for the machine", () => {
  test("is on disk, survives a restart and a busy chat, and is sent once", async () => {
    const file = `${ROOT}/held.json`;
    const store = heldTurnFile(file);
    setHeldTurnStore(store);
    const { sessionKey } = newChat("held");
    const resp = await post(sessionKey, "FROM-AN-AGENT", { fromAgent: true });
    expect(resp.status).toBe(202);
    expect(((await resp.json()) as { code: string }).code).toBe("machine_busy");
    expect(store.all()).toHaveLength(1);

    // The restart: the line and the memory of it are gone, the file is not.
    freshCeiling();
    _forgetHeldTurns();
    await personWrites(sessionKey, "a question of mine");
    restoreHeldTurns();
    room();
    await Bun.sleep(200);
    expect(said(sessionKey, "FROM-AN-AGENT")).toBe(0);
    expect(store.all()).toHaveLength(1);
    end(sessionKey);
    await until(() => said(sessionKey, "FROM-AN-AGENT") === 1);
    end(sessionKey);
    await until(() => store.all().length === 0);
    expect(said(sessionKey, "FROM-AN-AGENT")).toBe(1);
  });
});
