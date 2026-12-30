/**
 * `POST /api/chat` WITH `steer: true` HANDS THE MESSAGE TO THE RUNNING TURN.
 *
 * Real route, real database (`createTestAppContext`), a provider that never
 * answers: the first POST opens a turn, and the test plays the native turn's
 * part with `openSteerTarget` (what `driveTurn` does). A second POST with
 * `steer: true` must not answer `stream_in_flight` but 202; the person's row
 * is written when the turn takes the message, under the sender's key. A
 * message the turn never takes goes as a turn of its own once the first one
 * ends, so nothing is lost.
 * @covers CHAT-QUEUE-08
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { createChatRouter } from "./chat";
import type { AIProvider, StreamHandler } from "../providers/types";
import type { AppContext, Topic } from "../types";
import { offerSteer, openSteerTarget, resetTurnSteer } from "../lib/turn-steer";
import { lastRecentMessages } from "../lib/ripresa-boot";
import { nativeHistorySource } from "../providers/native/history-source";
import { historyFromPersistedThread } from "../providers/native/history-rehydrate";

const ROOT = testTmpDir("chat-steer");
let ctx: AppContext;
const handlers: StreamHandler[] = [];
let sent = 0;
let chat: ReturnType<typeof createChatRouter>;
/** The identity the gate would pin on a request, by its body's marker. */
let identityOf: (req: Request) => unknown = () => null;
/** What each turn handed the provider, in order. */
const sends: unknown[][] = [];
/** Set: reading the chat throws, as a busy database would inside the route. */
let topicReadThrows = false;

beforeAll(async () => {
  setupTestDataDir(`${ROOT}/data`);
  ctx = await createTestAppContext();
  (ctx as { broadcastToAll: (m: unknown) => void }).broadcastToAll = () => {};
  (ctx as { broadcastToTopicSubscribers: (id: string, m: unknown) => void }).broadcastToTopicSubscribers = () => {};
  (ctx as { requestIdentity: (req: Request) => unknown }).requestIdentity = (req) => identityOf(req);
  const readTopic = ctx.getTopicBySessionKey.bind(ctx);
  (ctx as { getTopicBySessionKey: typeof readTopic }).getTopicBySessionKey = (sk) => {
    if (topicReadThrows) throw new Error("SQLITE_BUSY: database is locked");
    return readTopic(sk);
  };
  const provider = {
    name: "topics",
    capabilities: new Set(["streaming"]),
    contextStrategy: "history-aware",
    get connected() { return true; },
    registerStreamHandler: (_sk: string, _rid: string | undefined, h: StreamHandler) => { handlers.push(h); },
    unregisterStreamHandler: () => {},
    sendChat: (...args: unknown[]) => { sent++; sends.push(args); return new Promise<{ runId?: string }>(() => {}); },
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
}, 30_000);
beforeEach(() => { resetTurnSteer(); sent = 0; topicReadThrows = false; });
afterAll(() => { resetTurnSteer(); cleanupTestDataDir(ROOT); });

function topic(name: string): string {
  const now = new Date().toISOString();
  const sessionKey = `topic:${name}`;
  ctx.saveSingleTopic({
    id: `t-${name}`, name, slug: name, parentId: null, links: [], sessionKey, color: "#5865f2", icon: "MessageSquare",
    createdAt: now, updatedAt: now, archived: false, provider: "topics",
  } as Topic);
  return sessionKey;
}

async function post(sessionKey: string, content: string, extra: Record<string, unknown> = {}): Promise<Response> {
  const url = new URL("http://topics.test/api/chat");
  const req = new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionKey, messages: [{ role: "user", content }], ...extra }),
  });
  const resp = (await chat(req, url, url.pathname, "POST"))!;
  if (resp.status === 200) resp.body?.cancel().catch(() => {});
  return resp;
}

async function steerStatus(sessionKey: string, id: string): Promise<Response> {
  const url = new URL(`http://topics.test/api/chat/steer?sessionKey=${encodeURIComponent(sessionKey)}&id=${encodeURIComponent(id)}`);
  return (await chat(new Request(url), url, url.pathname, "GET"))!;
}

async function endTurns(): Promise<void> {
  for (const h of handlers.splice(0)) {
    h.onTextDelta("Done.", "Done.");
    h.onDone({ result: "Done.", turnEnd: { end: "end_turn" } });
  }
  await Bun.sleep(80);
}

const userRows = (sessionKey: string, content: string) =>
  ctx.loadLocalMessages(sessionKey).filter((m) => m.role === "user" && m.content === content);

describe("steer into a running native turn", () => {
  test("202 instead of stream_in_flight; the row is written when the turn takes it, under the sender's key", async () => {
    const sk = topic("steer-taken");
    expect((await post(sk, "migra il server")).status).toBe(200);
    const target = openSteerTarget(sk);

    const resp = await post(sk, "usa la porta 2222", { steer: true, clientMessageId: "k-steer-1", dispatched: true });
    expect(resp.status).toBe(202);
    const { steered, steerId } = await resp.json() as { steered: boolean; steerId: string };
    expect(steered).toBe(true);
    // Not read by the model yet: no row.
    expect(userRows(sk, "usa la porta 2222")).toHaveLength(0);
    expect(await (await steerStatus(sk, steerId)).json()).toEqual({ state: "pending" });

    expect(target.take()).toEqual(["usa la porta 2222"]);
    await Bun.sleep(10);
    const rows = userRows(sk, "usa la porta 2222");
    expect(rows).toHaveLength(1);
    expect(await (await steerStatus(sk, steerId)).json()).toEqual({ state: "taken", messageId: rows[0]!.id });

    // The sender resending under the same key gets its row back, not a copy.
    const again = await post(sk, "usa la porta 2222", { clientMessageId: "k-steer-1", dispatched: true });
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ code: "duplicate_message", messageId: rows[0]!.id });

    target.close();
    await endTurns();
    expect(sent).toBe(1);
  });

  // @covers CHAT-QUEUE-10
  test("GET without an id says whether the running turn takes messages", async () => {
    const sk = topic("steer-accepting");
    const accepting = async () => {
      const url = new URL(`http://topics.test/api/chat/steer?sessionKey=${encodeURIComponent(sk)}`);
      return (await (await chat(new Request(url), url, url.pathname, "GET"))!.json()) as { accepting: boolean };
    };
    expect((await post(sk, "go")).status).toBe(200);
    expect(await accepting()).toEqual({ accepting: false });
    const target = openSteerTarget(sk);
    expect(await accepting()).toEqual({ accepting: true });
    target.close();
    await endTurns();
  });

  test("a turn that takes no messages queues it: 202, then its own turn once the session is free", async () => {
    const sk = topic("steer-closed");
    expect((await post(sk, "primo")).status).toBe(200);
    const resp = await post(sk, "secondo", { steer: true });
    expect(resp.status).toBe(202);
    const { steerId, queued } = await resp.json() as { steerId: string; queued: boolean };
    expect(queued).toBe(true);
    expect(await (await steerStatus(sk, steerId)).json()).toEqual({ state: "pending" });
    await endTurns();
    for (let i = 0; i < 400 && sent < 2; i++) await Bun.sleep(25);
    expect(sent).toBe(2);
    expect(userRows(sk, "secondo")).toHaveLength(1);
    await endTurns();
  }, 20_000);

  test("a message the turn never took goes as a turn of its own once the session is free", async () => {
    const sk = topic("steer-returned");
    expect((await post(sk, "prepara il deploy")).status).toBe(200);
    const target = openSteerTarget(sk);
    const resp = await post(sk, "e avvisa Giuseppe", { steer: true, clientMessageId: "k-steer-2" });
    expect(resp.status).toBe(202);
    const { steerId } = await resp.json() as { steerId: string };

    // The turn ends at a round that asked for no tool: nothing taken.
    target.close();
    await Bun.sleep(10);
    expect(sent).toBe(1);
    await endTurns();
    // The route's own start-up path takes a couple of seconds under load: wait on the fact, not a clock.
    for (let i = 0; i < 400 && sent < 2; i++) await Bun.sleep(25);

    expect(sent).toBe(2);
    expect(userRows(sk, "e avvisa Giuseppe")).toHaveLength(1);
    expect((await (await steerStatus(sk, steerId)).json() as { state: string }).state).toBe("returned");
    await endTurns();
  }, 20_000);

  test("an unknown steer id is a 404, not a guess", async () => {
    const resp = await steerStatus("topic:nobody", "steer-nope");
    expect(resp.status).toBe(404);
  });
});

describe("a steered row belongs to who wrote it (CHAT-AGENTMSG-02)", () => {
  test("the person's words are the person's, also when the last message said the same", async () => {
    const sk = topic("steer-same-words");
    ctx.appendLocalMessage(sk, "user", "carry on", undefined, [
      { kind: "agent-message", route: { from: { kind: "chat", id: "x", name: "Design", topicId: "x" }, to: { kind: "chat", id: "y", name: "Here" } } },
    ]);
    ctx.activeStreams.set(sk, { sessionKey: sk, messageId: "turn" } as never);
    const target = openSteerTarget(sk);
    try {
      expect((await post(sk, "carry on", { steer: true })).status).toBe(202);
      target.take();
      await Bun.sleep(10);
      expect(userRows(sk, "carry on").at(-1)!.blocks!.map((b) => b.kind)).toEqual(["steered"]);
    } finally {
      ctx.activeStreams.delete(sk);
      target.close();
    }
  });
});

describe("a steered row, once taken, stays answered", () => {
  test("the row carries the steered mark, the resume sweep skips it, the rebuilt history puts it before the answer", async () => {
    const sk = topic("steer-placement");
    expect((await post(sk, "prepara il deploy")).status).toBe(200);
    const target = openSteerTarget(sk);
    const resp = await post(sk, "e avvisa il cliente", { steer: true });
    expect(resp.status).toBe(202);
    const { messageId: turnRow } = await resp.json() as { messageId: string };
    target.take();
    await Bun.sleep(10);
    target.close();
    await endTurns();

    const rows = ctx.loadLocalMessages(sk);
    const steered = rows.find((m) => m.content === "e avvisa il cliente")!;
    expect(steered.blocks?.some((b) => b.kind === "steered" && b.into === turnRow)).toBe(true);
    // Stored after the turn's row, but the sweep reads the turn's row as the last.
    const last = lastRecentMessages(ctx.db, Date.now()).find((r) => r.sk === sk);
    expect(last?.id).toBe(turnRow);
    // Rebuilt for the next turn: the steered words before the answer, not after it as an open question.
    const history = historyFromPersistedThread(nativeHistorySource(ctx, sk), 0, null);
    expect(history.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(String(history[0]!.content)).toContain("e avvisa il cliente");
  });

  test("a resend under the same key while the message waits gets the same steer, and the model reads it once", async () => {
    const sk = topic("steer-dup-pending");
    expect((await post(sk, "migra")).status).toBe(200);
    const target = openSteerTarget(sk);
    const a = await post(sk, "porta 2222", { steer: true, clientMessageId: "k-dup" });
    const b = await post(sk, "porta 2222", { steer: true, clientMessageId: "k-dup" });
    expect([a.status, b.status]).toEqual([202, 202]);
    const [ja, jb] = [await a.json(), await b.json()] as Array<{ steerId: string }>;
    expect(jb.steerId).toBe(ja.steerId);
    expect(target.take()).toEqual(["porta 2222"]);
    target.close();
    await endTurns();
  });

  test("a returned message keeps its sender as the author of its row, and the model it asked for", async () => {
    const sk = topic("steer-author");
    expect((await post(sk, "primo")).status).toBe(200);
    const target = openSteerTarget(sk);
    // The row's author references a real device.
    ctx.db.run("INSERT OR IGNORE INTO devices (id, name, token_hash, created_at, role) VALUES (?,?,?,1,?)",
      ["dev-guest-1", "dev-guest-1", "h-dev-guest-1", "guest"]);
    identityOf = (req) => req.headers.get("x-test-guest") ? { role: "guest", deviceId: "dev-guest-1" } : null;
    const url = new URL("http://topics.test/api/chat");
    const req = new Request(url, {
      method: "POST", headers: { "content-type": "application/json", "x-test-guest": "1" },
      body: JSON.stringify({ sessionKey: sk, messages: [{ role: "user", content: "dal telefono" }], steer: true, model: "claude-scelto" }),
    });
    expect((await chat(req, url, url.pathname, "POST"))!.status).toBe(202);
    identityOf = () => null;
    target.close();
    await endTurns();
    for (let i = 0; i < 400 && sent < 2; i++) await Bun.sleep(25);
    const row = userRows(sk, "dal telefono")[0];
    expect(row?.authorDeviceId).toBe("dev-guest-1");
    // ...and the model it was sent with: the replay is the sender's request, not a bare one.
    expect(JSON.stringify(sends.at(-1))).toContain("claude-scelto");
    await endTurns();
  }, 20_000);

  test("a throw while sending a returned message neither ends the process nor loses the message", async () => {
    const sk = topic("steer-throw");
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => { unhandled.push(e); };
    process.on("unhandledRejection", onUnhandled);
    try {
      // No turn streams: the returned message is sent at once, and that first try throws inside the route.
      const target = openSteerTarget(sk);
      offerSteer(sk, "il secondo", { key: "k-throw", dispatched: false, dispatchedFor: [], author: null, into: null });
      topicReadThrows = true;
      target.close();
      await Bun.sleep(100);
      topicReadThrows = false;
      expect(unhandled).toEqual([]);
      // The next try, a few seconds later, goes through.
      for (let i = 0; i < 400 && sent < 1; i++) await Bun.sleep(25);
      expect(sent).toBe(1);
      expect(userRows(sk, "il secondo")).toHaveLength(1);
      await endTurns();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  }, 20_000);

  test("a returned message is not sent into a chat archived meanwhile", async () => {
    const sk = topic("steer-archived");
    expect((await post(sk, "primo")).status).toBe(200);
    const target = openSteerTarget(sk);
    const resp = await post(sk, "dopo l'archivio", { steer: true });
    const { steerId } = await resp.json() as { steerId: string };
    const t = ctx.getTopicBySessionKey(sk)!;
    ctx.saveSingleTopic({ ...t, archived: true });
    target.close();
    await endTurns();
    await Bun.sleep(300);
    expect(sent).toBe(1);
    expect(userRows(sk, "dopo l'archivio")).toHaveLength(0);
    expect((await (await steerStatus(sk, steerId)).json() as { state: string }).state).toBe("failed");
  });
});

