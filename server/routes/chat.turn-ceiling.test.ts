/**
 * THE MACHINE CEILING, through the real boot resume and the real chat route.
 * With the Mac over its ceiling, twenty cut turns are not resumed together,
 * a person's message starts at once, and when room comes back the chats
 * return in groups. @covers TURN-CEILING-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { createChatRouter } from "./chat";
import { riprendiTurniInterrotti } from "../lib/ripresa-boot";
import { createTurnCeiling, setSharedTurnCeiling, turnCeilingDefaults, type TurnCeiling } from "../services/turn-ceiling";
import type { AIProvider, StreamHandler } from "../providers/types";
import type { AppContext, Topic } from "../types";

const ROOT = testTmpDir("chat-turn-ceiling");
let ctx: AppContext;
let chat: ReturnType<typeof createChatRouter>;
let ceiling: TurnCeiling;
const handlers: StreamHandler[] = [];
const started: string[] = [];
const queuedLines: string[] = [];
/** Turns the rest of the machine has open: what puts it over the ceiling. */
let busyElsewhere = Array.from({ length: 12 }, (_, i) => `other-${i}`);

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
    registerStreamHandler: (_sk: string, _rid: string | undefined, h: StreamHandler) => { handlers.push(h); },
    unregisterStreamHandler: () => {},
    sendChat: (sessionKey: string) => { started.push(sessionKey); return new Promise<{ runId?: string }>(() => {}); },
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
  ceiling = createTurnCeiling({
    activeSessions: () => [...busyElsewhere, ...started],
    loadPerCore: () => null,
    onQueued: (sk, queued) => { if (queued) queuedLines.push(sk); },
  }, { ...turnCeilingDefaults(12, {}), mostActive: 12, pollMs: 3_600_000 });
  setSharedTurnCeiling(ceiling);
});
afterAll(async () => {
  ceiling.stop();
  setSharedTurnCeiling(null);
  for (const h of handlers.splice(0)) h.onDone({ result: "", turnEnd: { end: "end_turn" } });
  await Bun.sleep(80);
  cleanupTestDataDir(ROOT);
});

function newChat(name: string): string {
  const now = new Date().toISOString();
  const sessionKey = `topic:${name}`;
  ctx.saveSingleTopic({
    id: `t-${name}`, name, slug: name, parentId: null, links: [], sessionKey, color: "#5865f2", icon: "MessageSquare",
    createdAt: now, updatedAt: now, archived: false, provider: "topics",
  } as Topic);
  return sessionKey;
}

const until = async (done: () => boolean) => { for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(25); };

describe("over the machine ceiling", () => {
  const cut: string[] = [];

  test("twenty resumes wait in line instead of starting together", async () => {
    for (let i = 0; i < 20; i++) {
      const sessionKey = newChat(`cut${i}`);
      const row = ctx.appendLocalMessage(sessionKey, "user", `question ${i}`);
      ctx.db.run("UPDATE messages SET timestamp = ? WHERE id = ?", [new Date(Date.now() - 5 * 60_000).toISOString(), row.id]);
      cut.push(sessionKey);
    }
    // Not awaited: it ends when the last resumed turn ends.
    void riprendiTurniInterrotti({
      db: ctx.db, getTopicBySessionKey: ctx.getTopicBySessionKey, bootedAtMs: Date.now(),
    }, chat);
    await until(() => ceiling.queued().length + started.length >= 20);
    await Bun.sleep(150);
    expect(started).toEqual([]);
    expect([...ceiling.queued()].sort()).toEqual([...cut].sort());
    // Each waiting chat was told.
    expect(queuedLines).toHaveLength(20);
  });

  test("a person's message starts at once, in a new chat and in one waiting its resume", async () => {
    for (const sessionKey of [newChat("person"), cut[0]!]) {
      const url = new URL("http://topics.test/api/chat");
      const resp = (await chat(new Request(url, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionKey, messages: [{ role: "user", content: "typed in the composer" }] }),
      }), url, url.pathname, "POST"))!;
      expect(resp.status).toBe(200);
      resp.body?.cancel().catch(() => {});
    }
    await until(() => started.length >= 2);
    expect(started).toEqual(["topic:person", cut[0]!]);
  });

  test("when room comes back the chats return a group at a time, and a chat already written in is not resent", async () => {
    busyElsewhere = [];
    ceiling.pump();
    await until(() => started.length >= 2 + 4);
    await Bun.sleep(150);
    // One group of four, not the nineteen left. The chat the person wrote in takes no place and is not resent.
    expect(started).toHaveLength(2 + 4);
    expect(started.filter((sk) => sk === cut[0])).toHaveLength(1);
    expect(ceiling.queued()).toHaveLength(15);
  });
});
