/**
 * A SEND TO "topic:<full uuid>" LANDS ON THE CHAT'S REAL KEY "topic:<8>", AND AN UNKNOWN ID IS A 404.
 *
 * @covers CHAT-QUEUE-06
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { createChatRouter } from "./chat";
import type { AIProvider, StreamHandler } from "../providers/types";
import type { AppContext, Topic } from "../types";

const ROOT = testTmpDir("chat-full-id-key");
let ctx: AppContext;
let chat: ReturnType<typeof createChatRouter>;
const ID = "cfa46191-1234-4abc-8def-0123456789ab";

beforeAll(async () => {
  setupTestDataDir(`${ROOT}/data`);
  ctx = await createTestAppContext();
  (ctx as { broadcastToAll: (m: unknown) => void }).broadcastToAll = () => {};
  (ctx as { broadcastToTopicSubscribers: (id: string, m: unknown) => void }).broadcastToTopicSubscribers = () => {};
  const provider = {
    name: "topics", capabilities: new Set(["streaming"]), contextStrategy: "history-aware",
    get connected() { return true; },
    registerStreamHandler: (_sk: string, _rid: string | undefined, _h: StreamHandler) => {},
    unregisterStreamHandler: () => {},
    sendChat: async (_sk: string, _message: string, handler: StreamHandler) => {
      queueMicrotask(() => handler.onDone({ result: "ok", turnEnd: { end: "end_turn" } } as never));
      return { runId: "run" };
    },
    defaultModel: () => "fake-model", abort: async () => {}, start: () => {}, stop: () => {},
    complete: async () => ({ content: "" }),
  } as unknown as AIProvider;
  chat = createChatRouter(ctx, {
    resolveProvider: () => provider,
    detectLocalhostAutoNav: () => {}, bindTopicToProject: () => {}, resolveProjectRef: () => null,
    getProjectIdForTopic: () => null, getWorkspaceProjects: () => [], autoBindProject: () => {},
    watchSessionForSubagents: () => {}, updateUnreadCount: () => {},
    browserNavigatedTopics: new Set<string>(), WORKSPACE_DIR: `${ROOT}/ws`,
  } as never);
  const now = new Date().toISOString();
  ctx.saveSingleTopic({
    id: ID, name: "full", slug: "full", parentId: null, links: [], sessionKey: `topic:${ID.slice(0, 8)}`, color: "#5865f2",
    icon: "MessageSquare", createdAt: now, updatedAt: now, archived: false, provider: "topics",
  } as Topic);
}, 60_000);
afterAll(() => cleanupTestDataDir(ROOT));

async function post(sessionKey: string, content: string): Promise<Response> {
  const url = new URL("http://topics.test/api/chat");
  const req = new Request(url, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionKey, messages: [{ role: "user", content }], clientMessageId: `k-${content}` }),
  });
  const resp = (await chat(req, url, url.pathname, "POST"))!;
  if (resp.status === 200) resp.body?.cancel().catch(() => {});
  return resp;
}

describe("POST /api/chat with the full-uuid key", () => {
  test("stores the message under the short key", async () => {
    const resp = await post(`topic:${ID}`, "ciao-intero");
    expect(resp.status).toBe(200);
    const rows = ctx.db.query("SELECT session_key, content FROM messages WHERE content LIKE ?").all("%ciao-intero%") as { session_key: string }[];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.session_key === `topic:${ID.slice(0, 8)}`)).toBe(true);
  });
  test("404 on an id that names no chat", async () => {
    const resp = await post("topic:11111111-2222-4333-8444-555555555555", "x");
    expect(resp.status).toBe(404);
  });
});
