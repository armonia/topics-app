/**
 * WHOEVER READS A RE-ADOPTED TURN MID-REPLAY SEES ONLY THE REPLAY, SO THE
 * CHUNKS THAT FOLLOW ARE NOT WRITTEN A SECOND TIME.
 * @covers RESUME-06
 *
 * The reattach leg reuses the row and leaves its body in place, while the
 * provider says the turn again from its start. A window that reconnected after
 * the `stream:start` of that leg got the old body in the catch-up and appended
 * the replay to it: the first pieces showed twice until the turn ended.
 * Through the real reattach route, the real catch-up frame, the client's real
 * merge and the real history route.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { createChatRouter } from "./chat";
import { createHistoryRouter } from "./history";
import { buildStreamCatchupFrame } from "../lib/stream-catchup-frame";
import { flushTurnBody } from "../lib/turn-body-flush";
import { applyCatchupToMessages, type CatchupPayload } from "../../client/src/hooks/streamCatchupMerge";
import type { ChatMessage } from "../../client/src/types";
import type { AIProvider, StreamHandler } from "../providers/types";
import type { AppContext, ContentBlock, Topic } from "../types";

const ROOT = testTmpDir("chat-reattach-replay-view");
let ctx: AppContext;
beforeAll(async () => {
  setupTestDataDir(join(ROOT, "data"));
  ctx = await createTestAppContext();
});
afterAll(() => cleanupTestDataDir(ROOT));

const textOf = (m: { blocks?: readonly unknown[]; content?: string }) =>
  m.blocks?.length
    ? (m.blocks as ContentBlock[]).map((b) => (b.kind === "text" ? b.text : "")).join("")
    : m.content ?? "";

describe("a window that reads a re-adopted turn before the replay reaches it", () => {
  test("gets no piece twice, from the catch-up or from the history page", async () => {
    const now = new Date().toISOString();
    ctx.saveSingleTopic({ id: "replay-view", name: "replay-view", slug: "replay-view", parentId: null, links: [], sessionKey: "topic:replay-view", color: "#aabbcc", icon: "chat", createdAt: now, updatedAt: now, archived: false, provider: "claude-code" } as Topic);
    const sk = "topic:replay-view";
    ctx.appendLocalMessage(sk, "user", "write at length");
    const row = ctx.createPartialMessage(sk, "assistant");
    const before = "one two ";
    ctx.updateLastMessage(sk, { content: before, blocks: [{ kind: "woken", label: "build done" }, { kind: "text", text: before }] }, { rowId: row.id });

    let handler: StreamHandler | null = null;
    const provider = {
      name: "claude-code", capabilities: new Set(["streaming"]), contextStrategy: "inline-system",
      get connected() { return true; },
      registerStreamHandler: () => {}, unregisterStreamHandler: () => {},
      reattach: async (_sk: string, h: StreamHandler) => { handler = h; return "reattach-run"; },
      sendChat: () => { throw new Error("a reattach leg sends nothing"); },
      defaultModel: () => "claude-opus-5", abort: async () => {}, start: () => {}, stop: () => {}, complete: async () => ({ content: "" }),
    } as unknown as AIProvider;
    const chat = createChatRouter(ctx, {
      resolveProvider: () => provider, resolveProviderByName: () => provider,
      detectLocalhostAutoNav: () => {}, bindTopicToProject: () => {}, resolveProjectRef: () => null, getProjectIdForTopic: () => null,
      getWorkspaceProjects: () => [], autoBindProject: () => {}, watchSessionForSubagents: () => {}, updateUnreadCount: () => {},
      browserNavigatedTopics: new Set<string>(), WORKSPACE_DIR: join(ROOT, "ws"),
    } as never);
    const chatUrl = new URL("http://topics.test/api/chat");
    const body = JSON.stringify({ sessionKey: sk, messages: [], mode: "reattach", provider: "claude-code" });
    const resp = (await chat(new Request(chatUrl, { method: "POST", headers: { "content-type": "application/json" }, body }), chatUrl, chatUrl.pathname, "POST"))!;
    expect(resp.status).toBe(200);
    const reader = resp.body!.getReader();
    const drained = (async () => { while (!(await reader.read()).done) { /* the leg's frames */ } })();
    for (let i = 0; i < 200 && !handler; i++) await new Promise((r) => setTimeout(r, 5));
    const h = handler!;

    const catchup = () => {
      flushTurnBody(sk);
      const frame = buildStreamCatchupFrame({ sessionKey: sk, topicId: "replay-view", stream: ctx.isStreaming(sk)!, partial: ctx.getMessageById(row.id)! });
      return frame as unknown as CatchupPayload;
    };
    const history = createHistoryRouter(ctx, {
      matchHistoryRoute: (p: string) => decodeURIComponent(p.slice("/api/history/".length)),
      providerForSessionKey: () => provider,
    });
    const historyRow = async () => {
      const url = new URL(`http://topics.test/api/history/${encodeURIComponent(sk)}`);
      const res = (await history(new Request(url), url, url.pathname, "GET"))!;
      return ((await res.json()) as { messages: ChatMessage[] }).messages.find((m) => m.id === row.id)!;
    };
    /** The window as the restart left it, then the catch-up, then the replayed chunks it appends. */
    const windowAfter = (frame: CatchupPayload, deltas: string[]) => {
      const mine: ChatMessage = { id: row.id, role: "assistant", content: before, blocks: [{ kind: "text", text: before }], timestamp: now, partial: true };
      const [bubble] = applyCatchupToMessages([mine], frame, () => "unused", now);
      return deltas.reduce((text, d) => text + d, textOf(bubble!));
    };

    // Nothing replayed yet.
    expect(windowAfter(catchup(), ["one ", "two ", "three "])).toBe("one two three ");
    expect(textOf(await historyRow())).toBe("");
    // The record itself is untouched: only the view starts over.
    expect(textOf(ctx.getMessageById(row.id)!)).toBe(before);

    // Halfway through the replay.
    h.onTextDelta("one ", "one ");
    expect(windowAfter(catchup(), ["two ", "three "])).toBe("one two three ");
    const page = await historyRow();
    expect(textOf(page)).toBe("one ");
    // The mark the row opens with is written by no replay, and stays on screen.
    expect(page.blocks?.[0]).toEqual({ kind: "woken", label: "build done" });

    h.onTextDelta("two ", "one two ");
    h.onDone({ result: "one two " } as never);
    await drained;
  });
});
