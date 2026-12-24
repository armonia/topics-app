/**
 * The machine ceiling at the chat's door: above it the turns that start on their
 * own wait in line, a person's message starts at once. Through the real route.
 *
 * @covers KANBAN-TURN-CEILING-01
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { createChatRouter } from "./chat";
import { createTurnSlots, setTurnSlots, turnSlotsConfig, type TurnSlots, type TurnSlotsConfig } from "../services/turn-slots";
import type { AIProvider, StreamHandler } from "../providers/types";
import type { AppContext, Topic } from "../types";

const ROOT = testTmpDir("chat-turn-ceiling");
let ctx: AppContext;
let chat: ReturnType<typeof createChatRouter>;
let slots: TurnSlots;
const handlers = new Map<string, StreamHandler>();
const started: string[] = [];
let seq = 0;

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
    registerStreamHandler: (sk: string, _rid: string | undefined, h: StreamHandler) => { handlers.set(sk, h); },
    unregisterStreamHandler: () => {},
    sendChat: (sk: string) => { started.push(sk); return new Promise<{ runId?: string }>(() => {}); },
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

/** Ends every open turn and empties the line, so a test starts from an idle machine. */
afterEach(async () => {
  for (const q of slots.queued()) slots.cancel(q.sessionKey);
  setTurnSlots(null);
  await Bun.sleep(100);
  for (const [sk, h] of handlers) { h.onDone({ result: "", turnEnd: { end: "end_turn" } }); handlers.delete(sk); }
  await Bun.sleep(100);
  started.length = 0;
});
afterAll(() => cleanupTestDataDir(ROOT));

function install(config: Partial<TurnSlotsConfig>, loadPerCore: number | null = null): void {
  slots = createTurnSlots({
    openSessions: () => ctx.turnLedger!.snapshot().open.map((t) => t.sessionKey),
    loadPerCore: () => loadPerCore,
  }, { ...turnSlotsConfig(12, {}), pollMs: 10, ...config });
  setTurnSlots(slots);
}

function newChat(): string {
  const name = `c${++seq}`;
  const now = new Date().toISOString();
  const sessionKey = `topic:${name}`;
  ctx.saveSingleTopic({
    id: `t-${name}`, name, slug: name, parentId: null, links: [], sessionKey, color: "#5865f2", icon: "MessageSquare",
    createdAt: now, updatedAt: now, archived: false, provider: "topics",
  } as Topic);
  return sessionKey;
}

async function post(sessionKey: string, extra: Record<string, unknown> = {}): Promise<Response> {
  const url = new URL("http://topics.test/api/chat");
  const req = new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionKey, messages: [{ role: "user", content: "go" }], ...extra }),
  });
  const resp = (await chat(req, url, url.pathname, "POST"))!;
  resp.body?.cancel().catch(() => {});
  return resp;
}

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 300 && !done(); i++) await Bun.sleep(10);
}

describe("above the machine ceiling", () => {
  test("20 resumes do not start together, a person's message starts at once", async () => {
    install({ ceiling: 4, groupSize: 100 });
    for (let i = 0; i < 4; i++) await post(newChat());
    expect(started).toHaveLength(4);

    const resumed = Array.from({ length: 20 }, newChat);
    for (const sk of resumed) void post(sk, { ripresa: 1 });
    await Bun.sleep(200);
    expect(started).toHaveLength(4);
    expect(slots.queued().map((q) => q.sessionKey)).toEqual(resumed);

    const typed = newChat();
    expect((await post(typed)).status).toBe(200);
    expect(started.at(-1)).toBe(typed);
    expect(started).toHaveLength(5);
  });

  test("an idle machine takes the resumes a group at a time", async () => {
    install({ ceiling: 12, groupSize: 4, groupWindowMs: 60_000 });
    for (const sk of Array.from({ length: 20 }, newChat)) void post(sk, { ripresa: 1 });
    await until(() => started.length >= 4);
    await Bun.sleep(150);
    expect(started).toHaveLength(4);
    expect(slots.queued()).toHaveLength(16);
  });

  test("a queued wake starts when a place frees", async () => {
    install({ ceiling: 1 });
    const busy = newChat();
    await post(busy);
    const woken = newChat();
    void post(woken, { processExit: { processId: "p", exitCode: 0 } });
    await Bun.sleep(50);
    expect(started).toEqual([busy]);
    handlers.get(busy)!.onDone({ result: "", turnEnd: { end: "end_turn" } });
    handlers.delete(busy);
    await until(() => started.includes(woken));
    expect(started).toEqual([busy, woken]);
  });

  test("an agent over HTTP is not left hanging: 202, and the turn goes later", async () => {
    install({ ceiling: 12 }, 7.5);
    await post(newChat());
    const sk = newChat();
    const resp = await post(sk, { fromAgent: true });
    expect(resp.status).toBe(202);
    expect(slots.queued().map((q) => q.reason)).toEqual(["load"]);
  });
});
