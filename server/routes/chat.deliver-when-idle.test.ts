/**
 * `POST /api/chat` WITH `deliverWhenIdle: true` WAITS FOR THE END OF THE TURN.
 *
 * A message for a session that is working (a channel bridge's, say) must not
 * interrupt the turn and must not be lost: instead of `stream_in_flight` it is
 * answered 202, held, and sent as a turn of its own the moment the running
 * turn ends. Real route, real database, a provider that never answers on its own.
 * @covers CHAT-QUEUE-09, CHAT-QUEUE-12
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { createChatRouter } from "./chat";
import { createChatAbortRoutes } from "./topics-abort";
import type { AIProvider, StreamHandler } from "../providers/types";
import type { AppContext, Topic } from "../types";
import { openSteerTarget, resetTurnSteer } from "../lib/turn-steer";
import { createChannelRecall } from "../lib/channel-recall";

const ROOT = testTmpDir("chat-idle");
let ctx: AppContext;
const handlers: StreamHandler[] = [];
let sent = 0;
let chat: ReturnType<typeof createChatRouter>;
/** The identity the gate would pin on a request, by its body's marker. */
const identityOf: (req: Request) => unknown = () => null;
/** What each turn handed the provider, in order. */
const sends: unknown[][] = [];
/** Set: reading the chat throws, as a busy database would inside the route. */
let topicReadThrows = false;
/** What the fake bridge was asked to post, in order. */
const posted: string[][] = [];
/** A person writing from a channel: only such a sender may name a recall place. */
const SENDER = { channel: "discord", id: "u-1", name: "Someone" };
let stopRecall: () => void = () => {};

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
  const recall = createChannelRecall({ db: ctx.db as never, command: ["bridge"], run: async (argv) => { posted.push(argv); return { code: 0 }; } });
  stopRecall = recall.start();
  chat = createChatRouter(ctx, {
    channelRecall: recall,
    resolveProvider: () => provider,
    detectLocalhostAutoNav: () => {}, bindTopicToProject: () => {}, resolveProjectRef: () => null,
    getProjectIdForTopic: () => null, getWorkspaceProjects: () => [], autoBindProject: () => {},
    watchSessionForSubagents: () => {}, updateUnreadCount: () => {},
    browserNavigatedTopics: new Set<string>(), WORKSPACE_DIR: `${ROOT}/ws`,
  } as never);
}, 30_000);
beforeEach(() => { posted.length = 0; resetTurnSteer(); sent = 0; topicReadThrows = false; });
afterAll(() => { stopRecall(); resetTurnSteer(); cleanupTestDataDir(ROOT); });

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

async function endTurns(): Promise<void> {
  for (const h of handlers.splice(0)) {
    h.onTextDelta("Done.", "Done.");
    h.onDone({ result: "Done.", turnEnd: { end: "end_turn" } });
  }
  await Bun.sleep(80);
}

const userRows = (sessionKey: string, content: string) =>
  ctx.loadLocalMessages(sessionKey).filter((m) => m.role === "user" && m.content === content);

describe("deliver when idle", () => {
  test("a message for a working session is held, then sent as its own turn once the first ends", async () => {
    const sk = topic("idle-held");
    expect((await post(sk, "prepara il deploy")).status).toBe(200);

    const resp = await post(sk, "poi avvisa il canale", { deliverWhenIdle: true, clientMessageId: "k-idle-1" });
    expect(resp.status).toBe(202);
    expect(await resp.json()).toMatchObject({ queued: true, code: "queued_until_idle" });
    // It did not interrupt the running turn and was not sent yet.
    expect(sent).toBe(1);
    expect(userRows(sk, "poi avvisa il canale")).toHaveLength(0);

    await endTurns();
    for (let i = 0; i < 400 && sent < 2; i++) await Bun.sleep(25);
    expect(sent).toBe(2);
    expect(userRows(sk, "poi avvisa il canale")).toHaveLength(1);
    await endTurns();
  }, 20_000);

  test("without the flag the busy session still answers stream_in_flight", async () => {
    const sk = topic("idle-plain");
    expect((await post(sk, "primo")).status).toBe(200);
    const resp = await post(sk, "secondo");
    expect(resp.status).toBe(409);
    expect((await resp.json()).code).toBe("stream_in_flight");
    await endTurns();
  });

  test("a held message with a recall place registers when it is sent: the running turn's answer is not posted for it", async () => {
    const sk = topic("idle-recall");
    expect((await post(sk, "prima domanda")).status).toBe(200);
    const place = { platform: "discord", channel: "C9", thread: "T9" };
    const resp = await post(sk, "seconda domanda", { deliverWhenIdle: true, clientMessageId: "k-idle-r", recall: place, sender: SENDER });
    expect(resp.status).toBe(202);
    // Held, not yet sent: no place is owed an answer yet.
    const owed = () => (ctx.db as never as { query: (q: string) => { all: () => unknown[] } }).query("SELECT 1 FROM channel_recalls WHERE session_key = '" + sk + "'").all();
    expect(owed()).toHaveLength(0);

    // First turn ends: the held message starts its own turn, and nothing is posted for the earlier answer.
    await endTurns();
    for (let i = 0; i < 400 && sent < 2; i++) await Bun.sleep(25);
    expect(sent).toBe(2);
    expect(posted).toEqual([]);

    // Its own turn ends: the answer goes to the place, once.
    await endTurns();
    for (let i = 0; i < 100 && posted.length < 1; i++) await Bun.sleep(25);
    expect(posted).toEqual([["bridge", "send-to", "discord", "C9", "--thread", "T9", "Done."]]);
    await Bun.sleep(80);
    expect(posted).toHaveLength(1);
    const left = (ctx.db as never as { query: (q: string) => { all: () => unknown[] } }).query("SELECT 1 FROM channel_recalls WHERE session_key = '" + sk + "'").all();
    expect(left).toHaveLength(0);
  }, 20_000);

  test("a message that reaches a turn at once registers its recall place on the route", async () => {
    const sk = topic("idle-recall-now");
    expect((await post(sk, "domanda", { recall: { platform: "whatsapp", channel: "W1" }, sender: SENDER })).status).toBe(200);
    await endTurns();
    for (let i = 0; i < 100 && posted.length < 1; i++) await Bun.sleep(25);
    expect(posted).toEqual([["bridge", "send-to", "whatsapp", "W1", "Done."]]);
  }, 20_000);

  test("a steer that finds no turn in flight runs as its own turn and registers no recall: its sender delivers the stream", async () => {
    const sk = topic("steer-own-turn");
    const resp = await post(sk, "domanda", { steer: true, deliverWhenIdle: true, clientMessageId: "k-own", recall: { platform: "whatsapp", channel: "W2" }, sender: SENDER });
    expect(resp.status).toBe(200);
    await endTurns();
    await Bun.sleep(200);
    expect(posted).toEqual([]);
    const owed = (ctx.db as never as { query: (q: string) => { all: () => unknown[] } }).query("SELECT 1 FROM channel_recalls WHERE session_key = '" + sk + "'").all();
    expect(owed).toHaveLength(0);
  }, 20_000);

  /** The person's Stop, as a device other than the one that wrote would press it. */
  async function stop(sessionKey: string): Promise<void> {
    const abort = createChatAbortRoutes(ctx, {
      resolveProvider: () => ({ name: "topics", connected: false }) as unknown as AIProvider,
      goalLoop: { stopWaiting: () => false } as never,
    });
    const url = new URL("http://topics.test/api/chat/abort");
    const req = new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionKey }) });
    expect((await abort(req, url, url.pathname, "POST"))!.status).toBe(200);
  }

  const statusOf = async (sessionKey: string, id: string) => {
    const url = new URL(`http://topics.test/api/chat/steer?sessionKey=${encodeURIComponent(sessionKey)}&id=${id}`);
    return (await chat(new Request(url), url, url.pathname, "GET"))!.json();
  };

  test("a Stop gives a handed-over message back to its phone: not sent, not carried by the next turn", async () => {
    const sk = topic("handed-stop");
    expect((await post(sk, "long work")).status).toBe(200);
    const resp = await post(sk, "from the phone", { deliverWhenIdle: true, handedOver: true, clientMessageId: "k-hand-1" });
    expect(resp.status).toBe(202);
    const { steerId } = await resp.json();

    await stop(sk);
    expect(await statusOf(sk, steerId)).toMatchObject({ state: "held" });
    await Bun.sleep(150);
    expect((await post(sk, "from the desk")).status).toBe(200);
    expect(userRows(sk, "from the phone")).toHaveLength(0);
    await endTurns();
    await Bun.sleep(150);
    expect(userRows(sk, "from the phone")).toHaveLength(0);
  }, 20_000);

  test("a handed-over message leaves at the end of the turn, once, when nobody stops it", async () => {
    const sk = topic("handed-sent");
    expect((await post(sk, "long work")).status).toBe(200);
    const extra = { deliverWhenIdle: true, handedOver: true, clientMessageId: "k-hand-2" };
    const first = await (await post(sk, "from the phone", extra)).json();
    // Said again, its answer lost on a suspended phone: the same message.
    expect(await (await post(sk, "from the phone", extra)).json()).toMatchObject({ steerId: first.steerId });
    await endTurns();
    for (let i = 0; i < 400 && sent < 2; i++) await Bun.sleep(25);
    expect(userRows(sk, "from the phone")).toHaveLength(1);
    expect(await statusOf(sk, first.steerId)).toMatchObject({ state: "taken" });
    await endTurns();
  }, 20_000);

  test("the Stop is written down: after a restart it still answers held, by id or by key", async () => {
    const sk = topic("handed-restart");
    expect((await post(sk, "long work")).status).toBe(200);
    const extra = { deliverWhenIdle: true, handedOver: true, clientMessageId: "k-hand-3" };
    const { steerId } = await (await post(sk, "from the phone", extra)).json();
    // Its answer lost, the phone asks by its key.
    expect(await statusOf(sk, "k-hand-3")).toMatchObject({ state: "pending" });
    await stop(sk);
    // What a restart, or six hours, forget.
    resetTurnSteer();
    expect(await statusOf(sk, steerId)).toMatchObject({ state: "held" });
    expect(await statusOf(sk, "k-hand-3")).toMatchObject({ state: "held" });
    await endTurns();
    // The person sends it after all: the old Stop says nothing more of it.
    expect((await post(sk, "long work again")).status).toBe(200);
    await post(sk, "from the phone", extra);
    expect(await statusOf(sk, "k-hand-3")).toMatchObject({ state: "pending" });
    await endTurns();
  }, 20_000);

  test("«send now» takes a handed-over message out of the line and into the turn, once", async () => {
    const sk = topic("handed-now");
    expect((await post(sk, "long work")).status).toBe(200);
    const extra = { deliverWhenIdle: true, handedOver: true, clientMessageId: "k-hand-4" };
    const { steerId } = await (await post(sk, "from the phone", extra)).json();
    openSteerTarget(sk);
    const now = await (await post(sk, "from the phone", { steer: true, clientMessageId: "k-hand-4" })).json();
    expect(now).toMatchObject({ steered: true });
    expect(now.steerId).not.toBe(steerId);
    // The phone asks by its key: the turn has it now, not the line.
    expect(await statusOf(sk, "k-hand-4")).toMatchObject({ state: "pending" });
    // A Stop no longer takes it as a handed-over one.
    await stop(sk);
    expect(await statusOf(sk, now.steerId)).not.toMatchObject({ state: "held" });
    await endTurns();
    await Bun.sleep(150);
    expect(userRows(sk, "from the phone").length).toBeLessThanOrEqual(1);
  }, 20_000);
});
