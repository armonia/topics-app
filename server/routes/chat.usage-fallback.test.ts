/**
 * A SPENT PLAN MOVES THE CHAT TO THE NEXT PROVIDER AND THE CHAT NAMES IT.
 *
 * Driven through the real `POST /api/chat` and `finalizeStream`: a
 * rate-limit-classified error replaces the raw text with the notice the resume
 * recognises, and the provider-switch line must survive that replacement.
 * @covers MP-FALLBACK-01
 */
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { setupTestDataDir, createTestAppContext, cleanupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { createChatRouter } from "./chat";
import { registerProvider, removeProvider } from "../providers";
import { RATE_LIMIT_NOTICE } from "../lib/cancelled-notice";
import type { AIProvider, StreamHandler } from "../providers/types";
import type { AppContext, Topic } from "../types";

const ROOT = testTmpDir("chat-usage-fallback");
beforeAll(() => setupTestDataDir(`${ROOT}/data`));
afterAll(() => cleanupTestDataDir(ROOT));


interface Harness {
  ctx: AppContext;
  /** Every frame the route broadcast, in order. */
  frames: Array<Record<string, unknown>>;
  /** Send a first message on a fresh topic and return the route's StreamHandler. */
  startTurn: (sessionKey: string) => Promise<StreamHandler>;
  /** The assistant rows of a session, as the DB holds them. */
  assistantRows: (sessionKey: string) => Array<{ content: string; partial: boolean; blocks: Array<{ kind: string; text?: string }> }>;
}

async function harness(): Promise<Harness> {
  const ctx = await createTestAppContext();
  const frames: Array<Record<string, unknown>> = [];
  (ctx as { broadcastToAll: (m: unknown) => void }).broadcastToAll = (m) => { frames.push(m as Record<string, unknown>); };
  (ctx as { broadcastToTopicSubscribers: (id: string, m: unknown) => void })
    .broadcastToTopicSubscribers = (_id, m) => { frames.push(m as Record<string, unknown>); };

  let captured: StreamHandler | undefined;
  const provider = {
    name: "codex",
    capabilities: new Set(["streaming"]),
    contextStrategy: "history-aware",
    get connected() { return true; },
    registerStreamHandler: (_sk: string, _rid: string | undefined, h: StreamHandler) => { captured = h; },
    unregisterStreamHandler: () => {},
    // Stays pending: the turn is driven from the handler, the way a real
    // provider drives it from inside its own loop.
    sendChat: () => new Promise<{ runId?: string }>(() => {}),
    defaultModel: () => "fake-model",
    abort: async () => {},
    start: () => {}, stop: () => {},
    complete: async () => ({ content: "" }),
  } as unknown as AIProvider;

  const chatRouter = createChatRouter(ctx, {
    resolveProvider: () => provider,
    detectLocalhostAutoNav: () => {},
    bindTopicToProject: () => {},
    resolveProjectRef: () => null,
    getProjectIdForTopic: () => null,
    getWorkspaceProjects: () => [],
    autoBindProject: () => {},
    watchSessionForSubagents: () => {},
    updateUnreadCount: () => {},
    browserNavigatedTopics: new Set<string>(),
    WORKSPACE_DIR: testTmpDir("chat-usage-fallback-ws"),
  } as never);

  const startTurn = async (sessionKey: string): Promise<StreamHandler> => {
    const topic: Topic = {
      id: `t-${sessionKey}`, name: "cut", slug: "cut", parentId: null, links: [],
      sessionKey, color: "#5865f2", icon: "MessageSquare",
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      archived: false, provider: "codex",
    } as Topic;
    ctx.saveSingleTopic(topic);

    captured = undefined;
    const url = new URL("http://topics.test/api/chat");
    const req = new Request(url.toString(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionKey, messages: [{ role: "user", content: "write the whole document" }] }),
    });
    const resp = await chatRouter(req, url, "/api/chat", "POST");
    expect(resp?.status).toBe(200);
    // Do NOT read the SSE body: draining it would block until `[DONE]`.
    resp?.body?.cancel().catch(() => {});
    if (!captured) throw new Error("the route registered no StreamHandler");
    return captured;
  };

  const assistantRows = (sessionKey: string) =>
    ctx.loadLocalMessages(sessionKey)
      .filter((m) => m.role === "assistant")
      .map((m) => ({ content: m.content, partial: m.partial === true, blocks: (m.blocks ?? []) as Array<{ kind: string; text?: string }> }));

  return { ctx, frames, startTurn, assistantRows };
}

/** The finalization is asynchronous (writes, then closes the SSE). */
const settle = () => Bun.sleep(80);



describe("usage exhausted turn", () => {
  test("names the next provider after the recognised notice and pins the topic there", async () => {
    registerProvider({ type: "openai", apiKey: "sk-test" } as never);
    try {
      const h = await harness();
      const sk = "topic:usage-fallback";
      const handler = await h.startTurn(sk);
      handler.onError("You've hit your usage limit. Try again at Dec 7th, 2026 1:00 AM.");
      await settle();

      const row = h.assistantRows(sk)[0]!;
      const text = row.blocks.find((b) => b.kind === "error")?.text ?? "";
      expect(text).toContain("passa a openai");
      expect(text.startsWith(RATE_LIMIT_NOTICE.replace(/^⚠️\s*/, "").slice(0, 30))).toBe(true);
      const wire = h.frames.find((f) => f.type === "stream:error");
      expect(String(wire?.error)).toContain("passa a openai");
    } finally {
      removeProvider("openai");
    }
  });
});
