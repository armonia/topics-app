/**
 * Tool exec start and complete args use the cheap writer.
 *
 * @covers MEMGROW-01
 *
 * On a row that already has blocks, `onToolExecStart` and the complete
 * branch of `onToolArgsUpdate` must not call `updateToolCallFields`: that
 * writer reads the row with blocks, deep copies the timeline and rewrites
 * the whole row, once per tool. The cheap path (`addToolCallToLastMessage`
 * with mirrored blocks) skips the tool column and lets the turn flush
 * persist the in memory blocks.
 *
 * Proven on the real POST /api/chat with a fake provider that declares
 * `tool-phases`, driving start plus exec start plus complete args.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { createChatRouter } from "./chat";
import type { AIProvider, StreamHandler } from "../providers/types";
import type { AppContext, Topic, ToolCall } from "../types";
import { toolCallResultText } from "../../shared/lean-tool-call";

const ROOT = testTmpDir("chat-tool-exec-cheap-write");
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

/** What the provider does once the route hands it the handler. */
let drive: (h: StreamHandler) => void | Promise<void> = () => {};
const provider = {
  name: "topics", capabilities: new Set(["streaming", "tool-phases"]), contextStrategy: "inline-system",
  get connected() { return true; },
  registerStreamHandler: () => {}, unregisterStreamHandler: () => {},
  sendChat: async (_sk: string, _m: string, h: StreamHandler) => { setTimeout(() => drive(h), 5); return { runId: "run" }; },
  reattach: async (_sk: string, h: StreamHandler) => { setTimeout(() => drive(h), 5); return "reattach-run"; },
  defaultModel: () => "topics-model", abort: async () => {}, start: () => {}, stop: () => {}, complete: async () => ({ content: "" }),
} as unknown as AIProvider;

/** One request through the real route, read to its end. */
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

function lastRowId(sk: string): string {
  const row = ctx.db.prepare("SELECT id FROM messages WHERE session_key = ? ORDER BY sort_order DESC LIMIT 1").get(sk) as { id: string };
  return row.id;
}

function toolBlockOf(rowId: string, id: string): ToolCall | undefined {
  const blocks = ctx.getMessageById(rowId)?.blocks ?? [];
  return blocks.map((b) => (b as { toolCall?: ToolCall }).toolCall).find((tc) => tc?.id === id);
}

describe("tool exec start and complete args on a row with blocks", () => {
  test("exec start and complete args skip updateToolCallFields and the final blocks keep args and status", async () => {
    const sk = topic("cheap-tool-write", "topics");
    const original = ctx.updateToolCallFields;
    const fieldWrites: Array<{ toolCallId: string }> = [];
    (ctx as { updateToolCallFields: AppContext["updateToolCallFields"] }).updateToolCallFields = ((sessionKey: string, toolCallId: string, patch: Partial<ToolCall>, opts?: { rowId?: string }) => {
      fieldWrites.push({ toolCallId });
      return (original as AppContext["updateToolCallFields"])(sessionKey, toolCallId, patch, opts);
    }) as AppContext["updateToolCallFields"];
    let hadBlocksAtExecStart = false;
    try {
      await turn(sk, { messages: [{ role: "user", content: "go" }] }, (h) => {
        h.onToolStart("t-cheap", "Bash", { command: "echo hi" });
        // Precondition: the first tool write already put blocks on the row,
        // so the two events below run on a row that has blocks.
        const row = ctx.db.prepare("SELECT blocks FROM messages WHERE id = ?").get(lastRowId(sk)) as { blocks: string | null };
        hadBlocksAtExecStart = !!row.blocks && row.blocks !== "[]" && row.blocks !== "";
        h.onToolExecStart?.("t-cheap");
        h.onToolArgsUpdate?.("t-cheap", { command: "echo hi", timeout: 30 });
        h.onToolResult("t-cheap", "hi");
        h.onDone({ result: "done" } as never);
      });
    } finally {
      ctx.updateToolCallFields = original;
    }
    expect(hadBlocksAtExecStart).toBe(true);
    expect(fieldWrites.filter((w) => w.toolCallId === "t-cheap")).toEqual([]);
    const tool = toolBlockOf(lastRowId(sk), "t-cheap");
    expect(tool).toMatchObject({ status: "success", args: { command: "echo hi", timeout: 30 } });
    // The output survives the lean write that drops `result` when `detail` carries the same text.
    expect(toolCallResultText(tool)).toBe("hi");
  });
});
