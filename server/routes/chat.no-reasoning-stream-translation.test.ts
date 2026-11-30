/**
 * The reasoning stream handler calls no translation (card 6c40f660).
 *
 * `translation.text.peer` calls to the system translation daemon used to run
 * once per CLOSED SENTENCE while the model wrote, because `createStreamHandler`
 * wrapped its handler with `withReasoningTranslation`. That wrapper, and the
 * per-sentence stream it drove (`ReasoningTranslationService.createStream`),
 * are gone: a reasoning block is translated only once, on request, when a
 * person opens the row (`POST /api/reasoning/translate`). This proves the
 * handler the route builds never touches the translation table while the
 * model streams its reasoning.
 *
 * Proven on the real `POST /api/chat`, like the sibling `chat.tool-frames`
 * tests: a fake provider drives `onThinkingDelta`/`onThinkingEnd` and the
 * frames broadcast plus the `reasoning_translations` table are read back.
 * @covers REASONING-TRANSLATE-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { createChatRouter } from "./chat";
import type { AIProvider, StreamHandler } from "../providers/types";
import type { AppContext, Topic } from "../types";
import { ReasoningTranslationService } from "../reasoning-translation/service";

const ROOT = testTmpDir("chat-no-reasoning-stream-translation");
let ctx: AppContext;
const frames: Array<Record<string, unknown>> = [];
beforeAll(async () => {
  setupTestDataDir(join(ROOT, "data"));
  ctx = await createTestAppContext();
  (ctx as { broadcastToAll: (m: unknown) => void }).broadcastToAll = (m) => { frames.push(m as Record<string, unknown>); };
  (ctx as { broadcastToTopicSubscribers: (id: string, m: unknown) => void })
    .broadcastToTopicSubscribers = (_id, m) => { frames.push(m as Record<string, unknown>); };
});
afterAll(() => cleanupTestDataDir(ROOT));

function topic(tid: string, provider: string): string {
  const now = new Date().toISOString();
  ctx.saveSingleTopic({ id: tid, name: tid, slug: tid, parentId: null, links: [], sessionKey: `topic:${tid}`, color: "#aabbcc", icon: "chat", createdAt: now, updatedAt: now, archived: false, provider } as Topic);
  return `topic:${tid}`;
}

let drive: (h: StreamHandler) => void | Promise<void> = () => {};
const provider = {
  name: "claude-code", capabilities: new Set(["streaming"]), contextStrategy: "inline-system",
  get connected() { return true; },
  registerStreamHandler: () => {}, unregisterStreamHandler: () => {},
  sendChat: async (_sk: string, _m: string, h: StreamHandler) => { setTimeout(() => drive(h), 5); return { runId: "run" }; },
  reattach: async (_sk: string, h: StreamHandler) => { setTimeout(() => drive(h), 5); return "reattach-run"; },
  defaultModel: () => "claude-opus-5", abort: async () => {}, start: () => {}, stop: () => {}, complete: async () => ({ content: "" }),
} as unknown as AIProvider;

async function turn(sk: string, body: Record<string, unknown>, emit: (h: StreamHandler) => void | Promise<void>): Promise<void> {
  drive = emit;
  const chat = createChatRouter(ctx, {
    resolveProvider: () => provider, resolveProviderByName: () => provider,
    detectLocalhostAutoNav: () => {}, bindTopicToProject: () => {}, resolveProjectRef: () => null, getProjectIdForTopic: () => null,
    getWorkspaceProjects: () => [], autoBindProject: () => {}, watchSessionForSubagents: () => {}, updateUnreadCount: () => {},
    browserNavigatedTopics: new Set<string>(), WORKSPACE_DIR: join(ROOT, "ws"),
  } as never);
  const url = new URL("http://topics.test/api/chat");
  const resp = (await chat(new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionKey: sk, ...body }) }), url, url.pathname, "POST"))!;
  expect(resp.status).toBe(200);
  await new Response(resp.body).text();
}

function translatedRowCount(): number {
  return (ctx.db.prepare("SELECT COUNT(*) AS n FROM reasoning_translations").get() as { n: number }).n;
}

describe("the stream handler of a turn never calls the translation service", () => {
  test("multi-sentence reasoning deltas and the block's end leave no translation frame and no cached row", async () => {
    const sk = topic("no-reasoning-translation", "claude-code");
    frames.length = 0;
    const before = translatedRowCount();
    await turn(sk, { messages: [{ role: "user", content: "go" }] }, async (h) => {
      h.onThinkingDelta?.("First I need to read the failing test and see what it expects. ");
      h.onThinkingDelta?.("Then I will check the migration file for the new column.");
      h.onThinkingEnd?.();
      await new Promise((r) => setTimeout(r, 30));
      h.onTextDelta("Fatto.", "Fatto.");
      h.onDone({ result: "Fatto." } as never);
    });
    expect(frames.some((f) => f.type === "stream:reasoning_translation")).toBe(false);
    expect(translatedRowCount()).toBe(before);
  });
});

describe("the service itself carries no per-delta streaming surface any more", () => {
  test("`createStream` was removed, not just unwired", () => {
    expect((ReasoningTranslationService.prototype as unknown as Record<string, unknown>).createStream).toBeUndefined();
  });
});

describe("the route's own source never wires a translation wrapper onto the handler", () => {
  // The machine running this suite has no Apple translator, so an
  // integration round that drives real thinking deltas cannot see a
  // reintroduced wrapper fire: the adapter reports itself unavailable and
  // the wrapper quietly does nothing, passing either way. This is the gate
  // that actually catches it, on every machine.
  test("`chat-handler.ts` imports nothing from `reasoning-translation`", () => {
    const source = readFileSync(join(import.meta.dir, "chat-handler.ts"), "utf8");
    expect(source).not.toMatch(/reasoning-translation/);
  });
});
