/**
 * The error of a failed turn is written as a sentence, never as the raw JSON
 * body of the provider (card 3b1f876c, write path).
 * @covers TOPIC-PREVIEW-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { createChatRouter } from "./chat";
import { configureAttentionStore, getAttention, setBackgroundTasks, resetAttentionStore } from "../attention/store";
import { topicSubject } from "../../shared/attention";
import type { AIProvider, StreamHandler } from "../providers/types";
import type { Topic } from "../types";

// The store is a process singleton: leave it as the next file expects it.
afterAll(() => resetAttentionStore());

const ROOT = testTmpDir("chat-error-json");
beforeAll(() => setupTestDataDir(`${ROOT}/data`));
afterAll(() => cleanupTestDataDir(ROOT));

describe("a turn that fails with a JSON error body", () => {
  test("the error frame carries a sentence, not the JSON", async () => {
    const ctx = await createTestAppContext();
    const frames: Array<Record<string, unknown>> = [];
    (ctx as { broadcastToAll: (m: unknown) => void }).broadcastToAll = (m) => { frames.push(m as Record<string, unknown>); };
    (ctx as { broadcastToTopicSubscribers: (id: string, m: unknown) => void }).broadcastToTopicSubscribers = (_id, m) => { frames.push(m as Record<string, unknown>); };
    const pushes: unknown[] = [];
    configureAttentionStore({ sendPush: (p) => { pushes.push(p); } });
    let captured: StreamHandler | undefined;
    const provider = {
      name: "claude-code", capabilities: new Set(["streaming"]), contextStrategy: "history-aware",
      get connected() { return true; },
      registerStreamHandler: (_sk: string, _rid: string | undefined, h: StreamHandler) => { captured = h; },
      unregisterStreamHandler: () => {}, sendChat: () => new Promise<{ runId?: string }>(() => {}),
      defaultModel: () => "fake-model", abort: async () => {}, start: () => {}, stop: () => {}, complete: async () => ({ content: "" }),
      backgroundState: () => "running", hasBackgroundWork: () => true,
      adoptWokenTurn: (_sk: string, h: StreamHandler) => { captured = h; return true; },
    } as unknown as AIProvider;
    let unreadBumps = 0;
    const chatRouter = createChatRouter(ctx, {
      resolveProvider: () => provider, detectLocalhostAutoNav: () => {}, bindTopicToProject: () => {}, resolveProjectRef: () => null,
      getProjectIdForTopic: () => null, getWorkspaceProjects: () => [], autoBindProject: () => {}, watchSessionForSubagents: () => {},
      updateUnreadCount: () => { unreadBumps++; }, browserNavigatedTopics: new Set<string>(), WORKSPACE_DIR: `${ROOT}/ws`,
    } as never);
    const sk = "topic:err-json";
    ctx.saveSingleTopic({ id: "t-err-json", name: "wake", slug: "wake", parentId: null, links: [], sessionKey: sk, color: "#5865f2",
      icon: "MessageSquare", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), archived: false, provider: "claude-code" } as Topic);
    // The chat waits on a Monitor: background, nothing lit.
    const subject = topicSubject("t-err-json");
    setBackgroundTasks(subject, { bmon01: { kind: "monitor", label: "tail -f build.log", startedAt: new Date().toISOString() } });
    const url = new URL("http://topics.test/api/chat");
    const resp = await chatRouter(new Request(url.toString(), { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionKey: sk, messages: [], mode: "woken" }) }), url, "/api/chat", "POST");
    resp?.body?.cancel().catch(() => {});
    captured!.onError('API 429: {"type":"error","error":{"message":"All 6 accounts rate limited"}} (retried 27 times)');
    await Bun.sleep(80);

    const err = frames.find((f) => f.type === "stream:error");
    expect(String(err?.error)).not.toMatch(/[{}]/);
    expect(String(err?.error)).not.toContain("rate limited");
    const rows = ctx.db.query(`SELECT content FROM messages WHERE session_key = ?`).all(sk) as Array<{ content: string }>;
    const saved = rows.map((r) => r.content).join("\n");
    expect(saved).not.toMatch(/[{}]/);
    expect(saved).not.toContain("rate limited");
  });
});
