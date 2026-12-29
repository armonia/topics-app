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
import { declareSender } from "../lib/message-route";
import { openSteerTarget } from "../lib/turn-steer";
import { deliverProcessExit } from "../lib/process-exit-wake";
import { chatWake } from "../mail/waits/chat-wake";
import { createSubagentWake } from "../services/subagent-wake";
import { goalContinuationForChatRoute } from "../services/goal-continuation";
import { closeGoal, getActiveGoal, setGoal } from "../services/goals";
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
/** The row is written before the turn has its handler: a test that ends the turn needs both. */
const sentOnce = (sessionKey: string, text: string) => until(() => said(sessionKey, text) === 1 && open.has(sessionKey));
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

describe("a wake that found its chat busy", () => {
  test("keeps its place: it does not go to the back of the line", async () => {
    const { sessionKey } = newChat("busy-kept");
    const seen = subagentWake(sessionKey);
    await until(() => ceiling.queued().includes(sessionKey));
    await personWrites(sessionKey, "a question of mine");
    room();
    await Bun.sleep(200);
    // The machine is full again when the person's turn ends.
    busyElsewhere = ["elsewhere"];
    end(sessionKey);
    await until(() => seen.settled);
    expect(said(sessionKey, "CHILD-RESULT")).toBe(1);
    end(sessionKey);
  });
});

/** The goal loop of a server process, its judge always saying `continue`. */
function goalLoop() {
  const loop = goalContinuationForChatRoute({
    ctx,
    resolveProvider: () => ({ name: "fake", complete: async () => ({ content: "continue" }) }),
  });
  loop.useRoute(async (...a) => route(...a));
  return loop;
}
const turnEnded = (sessionKey: string, topicId: string) =>
  ({ sessionKey, topicId, dispatched: false, end: "end_turn" as const, discarded: false, pendingAsk: false, usedTools: true, lastAssistantText: "half done" });

describe("a goal nudge in line under the machine ceiling", () => {
  test("is on disk, and a restart still sends it", async () => {
    const store = heldTurnFile(`${ROOT}/held-goal.json`);
    setHeldTurnStore(store);
    const { sessionKey, topicId } = newChat("goal");
    setGoal(ctx.db, { topicId, content: "GOAL-TEXT" });
    await goalLoop().onTurnEnd(turnEnded(sessionKey, topicId));
    expect(store.all()).toHaveLength(1);
    expect(said(sessionKey, "GOAL-TEXT")).toBe(0);

    freshCeiling();
    _forgetHeldTurns();
    restoreHeldTurns();
    room();
    await sentOnce(sessionKey, "GOAL-TEXT");
    end(sessionKey);
    await until(() => store.all().length === 0);
    closeGoal(ctx.db, getActiveGoal(ctx.db, topicId)!.id, "abandoned");
  });

  test("is dropped when its goal is closed before its place comes", async () => {
    const store = heldTurnFile(`${ROOT}/held-closed-goal.json`);
    setHeldTurnStore(store);
    const { sessionKey, topicId } = newChat("closed-goal");
    setGoal(ctx.db, { topicId, content: "CLOSED-GOAL" });
    await goalLoop().onTurnEnd(turnEnded(sessionKey, topicId));
    expect(store.all()).toHaveLength(1);
    closeGoal(ctx.db, getActiveGoal(ctx.db, topicId)!.id, "abandoned");
    room();
    await until(() => store.all().length === 0);
    expect(said(sessionKey, "CLOSED-GOAL")).toBe(0);
  });
});

/** What services/channels posts: always `dispatched`, a `sender` when somebody is behind it. */
describe("a channel's turn over the machine ceiling", () => {
  const sender = { channel: "whatsapp", id: "39000", name: "Guest", owner: false };

  test("a person's message starts at once, owner or not", async () => {
    const { sessionKey } = newChat("channel-person");
    const resp = await post(sessionKey, "hello", { dispatched: true, sender: { ...sender, kind: "person" } });
    expect(resp.status).toBe(200);
    resp.body?.cancel().catch(() => {});
    await until(() => open.has(sessionKey));
    end(sessionKey);
  });

  test("a turn no person wrote waits in line, and starts when there is room", async () => {
    setHeldTurnStore(heldTurnFile(`${ROOT}/held-channel.json`));
    const { sessionKey } = newChat("channel-auto");
    for (let i = 0; i < 2; i++) {
      // The channel sends the same key again while it is told to wait.
      const resp = await post(sessionKey, "CRON-ROUND", { dispatched: true, turnKind: "auto", clientMessageId: "channels:1" });
      expect(resp.status).toBe(202);
    }
    expect(ceiling.queued()).toEqual([sessionKey]);
    room();
    await sentOnce(sessionKey, "CRON-ROUND");
    end(sessionKey);
  });

  test("an older channels service sends no mark: it starts at once", async () => {
    const { sessionKey } = newChat("channel-old");
    const resp = await post(sessionKey, "who knows", { dispatched: true, sender });
    expect(resp.status).toBe(200);
    resp.body?.cancel().catch(() => {});
    await until(() => open.has(sessionKey));
    end(sessionKey);
  });

  test("an automatic steer with no room is refused, not parked a second time", async () => {
    const { sessionKey } = newChat("channel-steer");
    const resp = await post(sessionKey, "a job's word", { dispatched: true, turnKind: "auto", steer: true, deliverWhenIdle: true });
    expect(resp.status).toBe(409);
    expect(ceiling.queued()).toEqual([]);
  });
});

describe("the ceiling turned off after a restart", () => {
  test("messages already on disk are sent", async () => {
    const store = heldTurnFile(`${ROOT}/held-off.json`);
    setHeldTurnStore(store);
    const { sessionKey } = newChat("off");
    expect((await post(sessionKey, "PARKED-BEFORE", { fromAgent: true })).status).toBe(202);
    ceiling.stop();
    setSharedTurnCeiling(null);
    _forgetHeldTurns();
    restoreHeldTurns();
    await sentOnce(sessionKey, "PARKED-BEFORE");
    end(sessionKey);
    await until(() => store.all().length === 0);
  });
});

describe("a steer message held for the machine", () => {
  // Two such messages were answered 202 and gone after a restart, with no row:
  // steered into a turn when their place came, they lived in memory alone.
  test("is still on disk when its place comes in a chat that takes steers", async () => {
    const store = heldTurnFile(`${ROOT}/held-steer.json`);
    setHeldTurnStore(store);
    const { sessionKey } = newChat("held-steer");
    const resp = await post(sessionKey, "STEER-HELD", { fromAgent: true, steer: true, clientMessageId: "verdicts-1" });
    expect(resp.status).toBe(202);
    expect(((await resp.json()) as { code: string }).code).toBe("machine_busy");
    freshCeiling();
    _forgetHeldTurns();
    // After the restart the chat is already working when the message's place comes.
    await personWrites(sessionKey, "a turn of mine");
    const target = openSteerTarget(sessionKey);
    restoreHeldTurns();
    room();
    await Bun.sleep(300);
    // Nobody has read it: a kill now must find it, in the file or in the chat's line.
    const inLine = ctx.db.query("SELECT 1 FROM waiting_messages WHERE message_key = 'verdicts-1'").all();
    expect(store.all().length + inLine.length).toBeGreaterThan(0);
    target.close();
    end(sessionKey);
    await sentOnce(sessionKey, "STEER-HELD");
    end(sessionKey);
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
    // The chat is busy: the message moves to its line, on disk, and only then leaves the file.
    await until(() => store.all().length === 0);
    expect(said(sessionKey, "FROM-AN-AGENT")).toBe(0);
    expect(ctx.db.query("SELECT text FROM waiting_messages WHERE session_key = ?").all(sessionKey)).toEqual([{ text: "FROM-AN-AGENT" }]);
    end(sessionKey);
    await sentOnce(sessionKey, "FROM-AN-AGENT");
    end(sessionKey);
    await until(() => store.all().length === 0);
    expect(said(sessionKey, "FROM-AN-AGENT")).toBe(1);
  });
});

/** The marks and the route of the row that says `text`. */
const blocksOf = (sessionKey: string, text: string) => ctx.loadLocalMessages(sessionKey).find((m) => m.role === "user" && m.content.includes(text))?.blocks ?? [];
function restart(): void {
  freshCeiling();
  _forgetHeldTurns();
  restoreHeldTurns();
  room();
}

describe("a row parked before a restart keeps who wrote it", () => {
  test("a hook's nudge saved without `internal` is not a person's message", async () => {
    const store = heldTurnFile(`${ROOT}/held-old-hook.json`);
    setHeldTurnStore(store);
    const { sessionKey } = newChat("old-hook");
    // The shape of a row in a real held-turns.json, written before `internal` existed.
    const content = "OLD-HOOK-NUDGE";
    store.put({
      id: `${sessionKey}\u0000${content}`, sessionKey,
      payload: JSON.stringify({
        sessionKey, messages: [{ role: "user", content }], hookNudge: 1, hookAsker: { hook: "retro-turn-end.py", endOfWork: true },
        clientMessageId: "held-d5cf5b59-0992-4c1b-b3f6-d50981607f44", origin: "automation",
      }),
    });
    restart();
    await sentOnce(sessionKey, content);
    expect(blocksOf(sessionKey, content).map((b) => b.kind)).toEqual(["hook-nudge"]);
    end(sessionKey);
    await until(() => store.all().length === 0);
  });

  test("a nudge claimed from outside is still dropped", async () => {
    const store = heldTurnFile(`${ROOT}/held-outside.json`);
    setHeldTurnStore(store);
    const { sessionKey } = newChat("outside-hook");
    expect((await post(sessionKey, "CLAIMED-NUDGE", { fromAgent: true, hookNudge: 1 })).status).toBe(202);
    restart();
    await sentOnce(sessionKey, "CLAIMED-NUDGE");
    expect(blocksOf(sessionKey, "CLAIMED-NUDGE").map((b) => b.kind)).toEqual(["agent-message"]);
    end(sessionKey);
    await until(() => store.all().length === 0);
  });

  test("an agent's message keeps the name of the chat that sent it", async () => {
    const store = heldTurnFile(`${ROOT}/held-named.json`);
    setHeldTurnStore(store);
    const { sessionKey } = newChat("named-to");
    const from = newChat("named-from");
    const url = new URL("http://topics.test/api/chat");
    const req = new Request(url, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionKey, messages: [{ role: "user", content: "FROM-A-NAMED-CHAT" }], fromAgent: true }),
    });
    declareSender(req, { sessionKey: from.sessionKey });
    expect((await chat(req, url, url.pathname, "POST"))!.status).toBe(202);
    restart();
    await sentOnce(sessionKey, "FROM-A-NAMED-CHAT");
    expect(blocksOf(sessionKey, "FROM-A-NAMED-CHAT")).toMatchObject([{ kind: "agent-message", route: { from: { kind: "chat", name: "named-from" } } }]);
    end(sessionKey);
    await until(() => store.all().length === 0);
  });
});
