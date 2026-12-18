/**
 * THE FINAL TEXT AFTER THE TOOLS REACHES THE ROW (card b0fb391e).
 *
 * On 18/12 two answers in one chat were rows of reasoning and tool calls with
 * an empty `content`. Neither was a finished turn: 67e21b76 ended
 * `closed-outside` with a tool (success) as its last block, e11c89ab ended
 * `stopped` on a thinking block. These tests pin down what holds today, on
 * the real `POST /api/chat` and the real `GET /api/history`:
 *
 *  - a turn of the real `NativeProvider` (canned SSE rounds, no network) that
 *    calls tools and then writes its answer keeps the answer, one or two tool
 *    rounds;
 *  - the one closer that leaves exactly the 18/12 fingerprint (`closed-outside`,
 *    timeline `[thinking, tool]`, empty `content`, no notice) is the history
 *    cleanup, on a native turn whose stream is not in memory (the window
 *    between a restart and the readoption): the native provider has no broker
 *    probe, so the cleanup cannot tell the turn is alive. It now says so in
 *    the log; the readoption that follows takes the row back and the final
 *    text lands on it.
 * @covers CHAT-PERSIST-03
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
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
/** The closing round: reasoning, then the answer in two deltas. */
const textRound = (text: string) => sse([
  { type: "message_start", message: { usage: { input_tokens: 10 } } },
  ...thinking(0, "now answer"),
  { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: text.slice(0, 5) } },
  { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: text.slice(5) } },
  { type: "content_block_stop", index: 1 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
]);

function topic(tid: string): string {
  const now = new Date().toISOString();
  ctx.saveSingleTopic({ id: tid, name: tid, slug: tid, parentId: null, links: [], sessionKey: `topic:${tid}`, color: "#aabbcc", icon: "chat", createdAt: now, updatedAt: now, archived: false, provider: "topics", projectPath: ws } as Topic);
  return `topic:${tid}`;
}

/** One request through the real route with `provider`, read to its end. */
async function post(sk: string, provider: AIProvider, body: Record<string, unknown>): Promise<void> {
  const chat = createChatRouter(ctx, {
    resolveProvider: () => provider, resolveProviderByName: () => provider,
    detectLocalhostAutoNav: () => {}, bindTopicToProject: () => {}, resolveProjectRef: () => null, getProjectIdForTopic: () => null,
    getWorkspaceProjects: () => [], autoBindProject: () => {}, watchSessionForSubagents: () => {}, updateUnreadCount: () => {},
    browserNavigatedTopics: new Set<string>(), WORKSPACE_DIR: ws,
  } as never);
  const url = new URL("http://topics.test/api/chat");
  const resp = (await chat(new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionKey: sk, ...body }) }), url, url.pathname, "POST"))!;
  expect(resp.status).toBe(200);
  await new Response(resp.body).text();
}

/** A turn of the real native runtime, the API answering `rounds` in order. */
async function nativeTurn(sk: string, rounds: string[]): Promise<void> {
  let n = 0;
  globalThis.fetch = (async () => new Response(rounds[Math.min(n++, rounds.length - 1)]!, { status: 200 })) as unknown as typeof fetch;
  try { await post(sk, native as unknown as AIProvider, { messages: [{ role: "user", content: "go" }] }); } finally { globalThis.fetch = realFetch; }
  expect(n).toBe(rounds.length);
}

/**
 * A detached native turn readopted after a restart, as the server reads it:
 * its journal replayed from the start through the real reader.
 */
function readoptedTurn(emit: (h: StreamHandler) => void): AIProvider {
  return {
    name: "topics", capabilities: new Set(["streaming", "tools", "thinking", "sessions", "abort", "tool-phases"]), contextStrategy: "history-aware",
    get connected() { return true; },
    registerStreamHandler: () => {}, unregisterStreamHandler: () => {},
    sendChat: async () => { throw new Error("a readoption never sends"); },
    reattach: async (_sk: string, h: StreamHandler) => {
      await new Promise((r) => setTimeout(r, 5));
      const reader = journalReader(h);
      emit(journalingHandler((line) => reader.push(line)));
      return "completed";
    },
    defaultModel: () => "claude-opus-5-5", abort: async () => {}, start: () => {}, stop: () => {}, complete: async () => ({ content: "" }),
  } as unknown as AIProvider;
}

type ReadMessage = { id: string; role: string; content: string; partial?: boolean; blocks?: ContentBlock[] };

/** `GET /api/history`, the read the client does, with the real native provider behind the session. */
async function readHistory(sk: string): Promise<ReadMessage[]> {
  const history = createHistoryRouter(ctx, {
    matchHistoryRoute: (p) => (p.startsWith("/api/history/") ? decodeURIComponent(p.slice("/api/history/".length)) : null),
    providerForSessionKey: () => native as unknown as AIProvider,
  });
  const path = `/api/history/${encodeURIComponent(sk)}`;
  const url = new URL(`http://topics.test${path}?limit=40`);
  return ((await (await history(new Request(url, { method: "GET" }), url, path, "GET"))!.json()) as { messages: ReadMessage[] }).messages;
}

/** The session's last assistant message as the client reads it, and the row itself. */
async function answerOf(sk: string) {
  const read = (await readHistory(sk)).filter((m) => m.role === "assistant").at(-1)!;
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
  test("one tool round, then text", async () => {
    const sk = topic("native-one");
    await nativeTurn(sk, [toolRound("tu_1"), textRound("Here is the answer.")]);
    expectAnswer(await answerOf(sk), "Here is the answer.", 1);
  });

  test("two tool rounds, then text", async () => {
    const sk = topic("native-two");
    await nativeTurn(sk, [toolRound("tu_a"), toolRound("tu_b"), textRound("Both checked, all good.")]);
    expectAnswer(await answerOf(sk), "Both checked, all good.", 2);
  });
});

describe("the history cleanup closes a live native turn's row in the restart window", () => {
  const usage = { inputTokens: 10, outputTokens: 5 };
  const toolCall = (h: StreamHandler, id: string) => {
    h.onThinkingStart?.(); h.onThinkingDelta?.("let me look"); h.onThinkingEnd?.();
    h.onToolStart(id, "Bash", {});
    h.onToolArgsUpdate?.(id, { command: "ls" });
    h.onToolExecStart?.(id);
    h.onToolResult(id, "a.txt");
  };

  /**
   * The row as a restart leaves it under a native turn that goes on in the
   * broker: open, its tools done, no text yet, and no stream in this process.
   */
  function openRowAfterRestart(sk: string, toolIds: string[]): string {
    ctx.appendLocalMessage(sk, "user", "go");
    const row = ctx.createPartialMessage(sk, "assistant");
    const blocks: ContentBlock[] = toolIds.flatMap((id) => [
      { kind: "thinking", text: "let me look" },
      { kind: "tool", toolCall: { id, name: "Bash", args: { command: "ls" }, status: "success", result: "a.txt" } },
    ] as ContentBlock[]);
    ctx.updateLastMessage(sk, { blocks }, { rowId: row.id });
    expect(ctx.isStreaming(sk)).toBeFalsy();
    return row.id;
  }

  for (const rounds of [["t1"], ["t1", "t2"]]) {
    test(`${rounds.length} tool round(s): the cleanup leaves the 18/12 fingerprint and says so, the readoption brings the text`, async () => {
      const sk = topic(`cleanup-${rounds.length}`);
      const rowId = openRowAfterRestart(sk, rounds);

      // A window reloads before the boot readopts the turn.
      const warn = spyOn(console, "warn");
      try {
        await readHistory(sk);
        const said = warn.mock.calls.map((c) => String(c[0]));
        expect(said.some((l) => l.includes(rowId) && l.includes("closed-outside"))).toBe(true);
      } finally { warn.mockRestore(); }
      const closed = ctx.getMessageById(rowId)!;
      expect(closed.partial).toBeFalsy();
      expect((closed as { endReason?: string }).endReason).toBe("closed-outside");
      expect(closed.content).toBe("");
      expect(kindsOf(closed.blocks).at(-1)).toBe("tool");

      // The readoption replays the journal from the start: the tools, then the answer.
      const text = rounds.length === 1 ? "Here is the answer." : "Both checked, all good.";
      await post(sk, readoptedTurn((h) => {
        for (const id of rounds) toolCall(h, id);
        h.onTextDelta(text.slice(0, 5), text.slice(0, 5));
        h.onTextDelta(text.slice(5), text);
        h.onDone({ result: text, turnEnd: { end: "end_turn" }, usage });
      }), { mode: "reattach", messages: [] });

      const a = await answerOf(sk);
      expect(a.read.id).toBe(rowId);
      expectAnswer(a, text, rounds.length);
    });
  }
});
