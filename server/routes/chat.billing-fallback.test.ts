/**
 * A FAILED BILLING (HTTP 402) MOVES THE CHAT OFF THAT PROVIDER AND HOLDS IT.
 *
 * Measured on 2026-12-08: a spent Claude plan moved chats to muse, muse
 * answered "API error 402 ... Billing verification failed" and every turn
 * there closed as an error, new chats included. Driven through the real
 * `POST /api/chat`: the 402 holds muse, pins the chat to the next provider,
 * asks the resume sweep to resend now, and the resend is answered there.
 * @covers MP-FALLBACK-01
 */
import { describe, expect, test, beforeAll, afterAll, afterEach } from "bun:test";
import { setupTestDataDir, createTestAppContext, cleanupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { createChatRouter } from "./chat";
import { getDefaultProviderName, registerProvider, removeProvider, setDefaultProvider } from "../providers";
import { pickFallbackProvider } from "../providers/usage-fallback";
import { clearRuntimeHold, holdForBillingFailure, isProviderHeld } from "../lib/provider-hold";
import { registerResumeNudge } from "../lib/resume-sweep-clock";
import type { AIProvider, StreamHandler } from "../providers/types";
import type { Topic } from "../types";

const ROOT = testTmpDir("chat-billing-fallback");
beforeAll(() => setupTestDataDir(`${ROOT}/data`));
afterAll(() => cleanupTestDataDir(ROOT));
afterEach(() => {
  clearRuntimeHold("muse");
  clearRuntimeHold("openai");
  registerResumeNudge(null);
});

const BILLING_402 = "Muse run failed: API error 402 [request_id=req_test]: Billing verification failed. Billing Issue. To use this API key, update the billing details.";

/** A provider driven from its captured handler, the way a real one drives it from its own loop. */
function fakeProvider(name: string, handlers: Map<string, StreamHandler>): AIProvider {
  return {
    name,
    capabilities: new Set(["streaming"]),
    contextStrategy: "history-aware",
    get connected() { return true; },
    registerStreamHandler: (_sk: string, _rid: string | undefined, h: StreamHandler) => { handlers.set(name, h); },
    unregisterStreamHandler: () => {},
    sendChat: () => new Promise<{ runId?: string }>(() => {}),
    defaultModel: () => "fake-model",
    abort: async () => {},
    start: () => {}, stop: () => {},
    complete: async () => ({ content: "" }),
  } as unknown as AIProvider;
}

const settle = () => Bun.sleep(80);

describe("billing failure on muse", () => {
  test("the turn is rerouted: muse is held, the chat moves on and the resend is answered by the other engine", async () => {
    registerProvider({ type: "openai", apiKey: "sk-test" } as never);
    try {
      const ctx = await createTestAppContext();
      (ctx as { broadcastToAll: (m: unknown) => void }).broadcastToAll = () => {};
      (ctx as { broadcastToTopicSubscribers: (id: string, m: unknown) => void }).broadcastToTopicSubscribers = () => {};
      const handlers = new Map<string, StreamHandler>();
      const fakes = new Map([["muse", fakeProvider("muse", handlers)], ["openai", fakeProvider("openai", handlers)]]);
      const chatRouter = createChatRouter(ctx, {
        // The route asks which provider the topic talks to: the topic's own pin.
        resolveProvider: (topic?: Topic | null) => fakes.get(topic?.provider ?? "muse") ?? fakes.get("muse")!,
        detectLocalhostAutoNav: () => {},
        bindTopicToProject: () => {},
        resolveProjectRef: () => null,
        getProjectIdForTopic: () => null,
        getWorkspaceProjects: () => [],
        autoBindProject: () => {},
        watchSessionForSubagents: () => {},
        updateUnreadCount: () => {},
        browserNavigatedTopics: new Set<string>(),
        WORKSPACE_DIR: testTmpDir("chat-billing-fallback-ws"),
      } as never);
      let nudges = 0;
      registerResumeNudge(() => { nudges++; });

      const sessionKey = "topic:billing-fallback";
      const topic = {
        id: "t-billing", name: "billing", slug: "billing", parentId: null, links: [],
        sessionKey, color: "#5865f2", icon: "MessageSquare",
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        archived: false, provider: "muse",
      } as Topic;
      ctx.saveSingleTopic(topic);
      const send = async () => {
        const url = new URL("http://topics.test/api/chat");
        const resp = await chatRouter(new Request(url.toString(), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionKey, messages: [{ role: "user", content: "summarise the report" }] }),
        }), url, "/api/chat", "POST");
        expect(resp?.status).toBe(200);
        resp?.body?.cancel().catch(() => {});
      };

      await send();
      handlers.get("muse")!.onError(BILLING_402);
      await settle();

      expect(isProviderHeld("muse")).toBe(true);
      const moved = ctx.getTopicById(topic.id);
      expect(moved?.provider).toBe("openai");
      expect(nudges).toBe(1);

      // What the nudged sweep does: resend the unanswered message, routed by the topic's pin.
      await send();
      const answering = handlers.get("openai");
      expect(answering).toBeDefined();
      answering!.onTextDelta("answer from openai", "answer from openai");
      answering!.onDone();
      await settle();
      const last = ctx.loadLocalMessages(sessionKey).filter((m) => m.role === "assistant").at(-1);
      expect(last?.content).toContain("answer from openai");
    } finally {
      removeProvider("openai");
    }
  });

  test("the fallback target and the default for new chats skip a provider held for billing", () => {
    holdForBillingFailure("muse");
    const candidates = [
      { name: "muse", connected: true, streams: true },
      { name: "openai", connected: true, streams: true },
    ];
    // The 2026-12-08 path: the Claude plan is spent and muse ranked next.
    expect(pickFallbackProvider("claude-code", candidates, isProviderHeld)).toBe("openai");

    registerProvider({ type: "openai", apiKey: "sk-test" } as never);
    registerProvider({ type: "claude", apiKey: "sk-ant-test" } as never);
    try {
      setDefaultProvider("openai");
      expect(getDefaultProviderName()).toBe("openai");
      holdForBillingFailure("openai");
      expect(getDefaultProviderName()).toBe("claude");
      clearRuntimeHold("openai");
      expect(getDefaultProviderName()).toBe("openai");
    } finally {
      removeProvider("openai");
      removeProvider("claude");
    }
  });
});
