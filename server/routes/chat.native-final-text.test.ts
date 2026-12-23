/**
 * THE FINAL TEXT AFTER THE TOOLS REACHES THE ROW (card b0fb391e).
 *
 * On 18/12 three answers in one chat were rows of reasoning and tool calls
 * with an empty `content`: the model had written its final text, it was in the
 * conversation, and the chat showed nothing under the tools. Two doors lost it:
 *
 *  - the native loop handed the handler only `text_delta`s. Text that reached
 *    a block any other way (a `content_block_start` already carrying it) went
 *    to the history and never to the route, which writes what the handler gets;
 *  - the route read the final text off `onDone` from `text`/`content`, fields
 *    no provider fills, while the native runtime puts it in `result`.
 *
 * Proven on the real `POST /api/chat` and the real `GET /api/history`, with the
 * real `NativeProvider` answering canned SSE rounds (no network), and with a
 * turn read back through the detached runtime's journal.
 * @covers CHAT-PERSIST-03
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { createChatRouter } from "./chat";
import { createHistoryRouter } from "./history";
import { NativeProvider } from "../providers/native/provider";
import { journalingHandler, journalReader } from "../providers/native/turn-journal";
import type { AIProvider, StreamHandler } from "../providers/types";
import type { AppContext, ContentBlock, Topic } from "../types";

const ROOT = testTmpDir("chat-native-final-text");
const REAL_HOME = process.env.HOME;
const realFetch = globalThis.fetch;
let ctx: AppContext;
let native: NativeProvider;
let home: string;
let ws: string;

beforeAll(async () => {
  setupTestDataDir(join(ROOT, "data"));
  ctx = await createTestAppContext();
  (ctx as { broadcastToAll: (m: unknown) => void }).broadcastToAll = () => {};
  (ctx as { broadcastToTopicSubscribers: (id: string, m: unknown) => void }).broadcastToTopicSubscribers = () => {};
  // A fresh fake token under a scratch HOME: the provider never reaches the network.
  home = mkdtempSync(join(tmpdir(), "native-final-text-home-"));
  ws = mkdtempSync(join(tmpdir(), "native-final-text-ws-"));
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "fake-but-fresh", refreshToken: "r", expiresAt: Date.now() + 3_600_000 } }));
  process.env.HOME = home;
  native = new NativeProvider({ type: "native", defaultWorkspace: ws, model: "claude-opus-5-5" } as never);
});

afterAll(() => {
  globalThis.fetch = realFetch;
  try { native.stop(); } catch { /* nothing running */ }
  if (REAL_HOME === undefined) delete process.env.HOME; else process.env.HOME = REAL_HOME;
  for (const d of [home, ws]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* scratch */ } }
  cleanupTestDataDir(ROOT);
});

const sse = (events: unknown[]) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
const thinking = (index: number, text: string) => [
  { type: "content_block_start", index, content_block: { type: "thinking", thinking: "" } },
  { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: text } },
  { type: "content_block_delta", index, delta: { type: "signature_delta", signature: "sig" } },
  { type: "content_block_stop", index },
];
/** A round that reasons and calls `bash`. */
const toolRound = (id: string) => sse([
  { type: "message_start", message: { usage: { input_tokens: 10 } } },
  ...thinking(0, "let me look"),
  { type: "content_block_start", index: 1, content_block: { type: "tool_use", id, name: "bash", input: {} } },
  { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"command":"echo hi"}' } },
  { type: "content_block_stop", index: 1 },
  { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 4 } },
]);
/** The closing round: reasoning, then the answer. `atStart` puts the text in `content_block_start` instead of deltas. */
const textRound = (text: string, atStart = false) => sse([
  { type: "message_start", message: { usage: { input_tokens: 10 } } },
  ...thinking(0, "now answer"),
  ...(atStart
    ? [{ type: "content_block_start", index: 1, content_block: { type: "text", text } }]
    : [
      { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: text.slice(0, 5) } },
      { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: text.slice(5) } },
    ]),
  { type: "content_block_stop", index: 1 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
]);

function topic(tid: string, provider: string): string {
  const now = new Date().toISOString();
  ctx.saveSingleTopic({ id: tid, name: tid, slug: tid, parentId: null, links: [], sessionKey: `topic:${tid}`, color: "#aabbcc", icon: "chat", createdAt: now, updatedAt: now, archived: false, provider, projectPath: ws } as Topic);
  return `topic:${tid}`;
}

/** One request through the real route with `provider`, read to its end. */
async function turn(sk: string, provider: AIProvider): Promise<void> {
  const chat = createChatRouter(ctx, {
    resolveProvider: () => provider, resolveProviderByName: () => provider,
    detectLocalhostAutoNav: () => {}, bindTopicToProject: () => {}, resolveProjectRef: () => null, getProjectIdForTopic: () => null,
    getWorkspaceProjects: () => [], autoBindProject: () => {}, watchSessionForSubagents: () => {}, updateUnreadCount: () => {},
    browserNavigatedTopics: new Set<string>(), WORKSPACE_DIR: ws,
  } as never);
  const url = new URL("http://topics.test/api/chat");
  const resp = (await chat(new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionKey: sk, messages: [{ role: "user", content: "go" }] }) }), url, url.pathname, "POST"))!;
  expect(resp.status).toBe(200);
  await new Response(resp.body).text();
}

/** A turn of the real native runtime, the API answering `rounds` in order. */
async function nativeTurn(sk: string, rounds: string[]): Promise<void> {
  let n = 0;
  globalThis.fetch = (async () => new Response(rounds[Math.min(n++, rounds.length - 1)]!, { status: 200 })) as unknown as typeof fetch;
  try { await turn(sk, native as unknown as AIProvider); } finally { globalThis.fetch = realFetch; }
  expect(n).toBe(rounds.length);
}

/** A detached native turn as the server reads it: every event written to the journal and folded back. */
function journaledTurn(emit: (h: StreamHandler) => void): AIProvider {
  return {
    name: "topics", capabilities: new Set(["streaming", "tools", "thinking", "sessions", "abort", "tool-phases"]), contextStrategy: "history-aware",
    get connected() { return true; },
    registerStreamHandler: () => {}, unregisterStreamHandler: () => {},
    sendChat: async (_sk: string, _m: string, h: StreamHandler) => {
      await new Promise((r) => setTimeout(r, 5));
      const reader = journalReader(h);
      emit(journalingHandler((line) => reader.push(line)));
      return {};
    },
    defaultModel: () => "claude-opus-5-5", abort: async () => {}, start: () => {}, stop: () => {}, complete: async () => ({ content: "" }),
  } as unknown as AIProvider;
}

/** The session's last assistant message as the client reads it, and the row itself. */
async function answerOf(sk: string) {
  const history = createHistoryRouter(ctx, {
    matchHistoryRoute: (p) => (p.startsWith("/api/history/") ? decodeURIComponent(p.slice("/api/history/".length)) : null),
    providerForSessionKey: () => native as unknown as AIProvider,
  });
  const path = `/api/history/${encodeURIComponent(sk)}`;
  const url = new URL(`http://topics.test${path}?limit=40`);
  const body = (await (await history(new Request(url, { method: "GET" }), url, path, "GET"))!.json()) as { messages: Array<{ id: string; role: string; content: string; partial?: boolean; blocks?: ContentBlock[] }> };
  const read = body.messages.filter((m) => m.role === "assistant").at(-1)!;
  return { read, row: ctx.getMessageById(read.id)! };
}

const textsOf = (blocks: ContentBlock[] | undefined) => (blocks ?? []).filter((b) => b.kind === "text").map((b) => (b as { text: string }).text);
const kindsOf = (blocks: ContentBlock[] | undefined) => (blocks ?? []).map((b) => b.kind);

function expectAnswer(a: Awaited<ReturnType<typeof answerOf>>, text: string, tools: number) {
  for (const m of [a.read, a.row]) {
    expect(m.partial).toBeFalsy();
    expect(m.content).toBe(text);
    expect(textsOf(m.blocks)).toEqual([text]);
    expect(m.blocks?.at(-1)).toEqual({ kind: "text", text });
    expect(kindsOf(m.blocks).filter((k) => k === "tool")).toHaveLength(tools);
  }
}

describe("the real native runtime: tools, then the final text", () => {
  test("one tool round, then text streamed as deltas", async () => {
    const sk = topic("native-one-delta", "topics");
    await nativeTurn(sk, [toolRound("tu_1"), textRound("Here is the answer.")]);
    expectAnswer(await answerOf(sk), "Here is the answer.", 1);
  });

  test("one tool round, then text that arrives with its block's start", async () => {
    const sk = topic("native-one-start", "topics");
    await nativeTurn(sk, [toolRound("tu_1"), textRound("Here is the answer.", true)]);
    expectAnswer(await answerOf(sk), "Here is the answer.", 1);
  });

  test("two tool rounds, then text", async () => {
    const sk = topic("native-two-delta", "topics");
    await nativeTurn(sk, [toolRound("tu_a"), toolRound("tu_b"), textRound("Both checked, all good.")]);
    expectAnswer(await answerOf(sk), "Both checked, all good.", 2);
  });

  test("two tool rounds, then text that arrives with its block's start", async () => {
    const sk = topic("native-two-start", "topics");
    await nativeTurn(sk, [toolRound("tu_a"), toolRound("tu_b"), textRound("Both checked, all good.", true)]);
    expectAnswer(await answerOf(sk), "Both checked, all good.", 2);
  });
});

describe("a detached native turn whose final text is only in its end", () => {
  const usage = { inputTokens: 10, outputTokens: 5 };
  const toolCall = (h: StreamHandler, id: string) => {
    h.onThinkingStart?.(); h.onThinkingDelta?.("let me look"); h.onThinkingEnd?.();
    h.onToolStart(id, "Bash", {});
    h.onToolArgsUpdate?.(id, { command: "ls" });
    h.onToolExecStart?.(id);
    h.onToolResult(id, "a.txt");
  };

  test("one tool call: the text in `result` reaches the row and the history", async () => {
    const sk = topic("journal-one", "topics");
    await turn(sk, journaledTurn((h) => {
      toolCall(h, "t1");
      h.onDone({ result: "Here is the answer.", turnEnd: { end: "end_turn" }, usage });
    }));
    expectAnswer(await answerOf(sk), "Here is the answer.", 1);
  });

  test("two tool rounds with prose between them: only the missing final text is added", async () => {
    const sk = topic("journal-two", "topics");
    await turn(sk, journaledTurn((h) => {
      h.onTextDelta("Checking. ", "Checking. ");
      toolCall(h, "t1");
      toolCall(h, "t2");
      h.onDone({ result: "Done.", turnEnd: { end: "end_turn" }, usage });
    }));
    const a = await answerOf(sk);
    for (const m of [a.read, a.row]) {
      expect(m.content).toBe("Checking. Done.");
      expect(textsOf(m.blocks)).toEqual(["Checking. ", "Done."]);
      expect(m.blocks?.at(-1)).toEqual({ kind: "text", text: "Done." });
    }
  });

  test("a final text the stream already carried is not written twice", async () => {
    const sk = topic("journal-streamed", "topics");
    await turn(sk, journaledTurn((h) => {
      toolCall(h, "t1");
      h.onTextDelta("Here is ", "Here is ");
      h.onTextDelta("the answer.", "Here is the answer.");
      h.onDone({ result: "Here is the answer.", turnEnd: { end: "end_turn" }, usage });
    }));
    expectAnswer(await answerOf(sk), "Here is the answer.", 1);
  });
});
