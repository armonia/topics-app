/**
 * `POST /api/chat` WITH `deliverWhenIdle: true` WAITS FOR THE END OF THE TURN.
 *
 * A message for a session that is working (a channel bridge's, say) must not
 * interrupt the turn and must not be lost: instead of `stream_in_flight` it is
 * answered 202, held, and sent as a turn of its own the moment the running
 * turn ends. Real route, real database, a provider that never answers on its own.
 * @covers CHAT-QUEUE-09
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { createChatRouter } from "./chat";
import type { AIProvider, StreamHandler } from "../providers/types";
import type { AppContext, Topic } from "../types";
import { resetTurnSteer } from "../lib/turn-steer";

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
});
