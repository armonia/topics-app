/**
 * A STOP CLOSES THE QUESTION PANEL ON SCREEN, WITHOUT A RELOAD (card 12dfcb72).
 *
 * The question a turn asked (`ask_user_question`, status `waiting_for_input`)
 * survives the death of its asker, but not the person's own Stop: that is the
 * explicit cancel. The row must end as `error` + `askEnded: 'cancelled'`, and
 * the screens must be TOLD (`stream:tool_result`), or the panel stays clickable
 * until a reload.
 *
 * @covers CHAT-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { createTopicsRouter } from "./topics";
import { registerProvider, removeProvider } from "../providers";
import type { Topic, ToolCall } from "../types";

const ROOT = testTmpDir("topics-abort-question");
beforeAll(() => setupTestDataDir(`${ROOT}/data`));
afterAll(() => cleanupTestDataDir(ROOT));

registerProvider({ type: "openai", apiKey: "" } as never);
afterAll(() => { try { removeProvider("openai"); } catch { /* already gone */ } });

const SCHEMA = { kind: "questions", questions: [{ question: "Which one?", options: [{ label: "A" }, { label: "B" }] }] };

async function stopWithOpenQuestion(sessionKey: string, opts: { askerGone: boolean }) {
  const ctx = await createTestAppContext();
  const sent: Array<Record<string, unknown>> = [];
  const original = ctx.broadcastToAll;
  ctx.broadcastToAll = (m) => { sent.push(m as unknown as Record<string, unknown>); return original(m); };
  ctx.saveSingleTopic({
    id: `t-${sessionKey}`, name: "stop", slug: "stop", parentId: null, links: [], sessionKey,
    color: "#5865f2", icon: "MessageSquare", createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(), archived: false, provider: "openai",
  } as Topic);
  const router = createTopicsRouter(ctx);
  ctx.appendLocalMessage(sessionKey, "user", "chiedimi qualcosa");
  const turn = ctx.createPartialMessage(sessionKey, "assistant");
  ctx.startStream(sessionKey, turn.id, new AbortController());
  ctx.addToolCallToLastMessage(sessionKey, {
    id: "toolu_ask", name: "ask_user_question", args: { questions: SCHEMA.questions }, status: "running", startedAt: Date.now(),
  } as ToolCall);
  ctx.updateToolCallFields(sessionKey, "toolu_ask", {
    status: "waiting_for_input", userInputSchema: SCHEMA, ...(opts.askerGone ? { askerGone: true } : {}),
  } as never, { rowId: turn.id });
  const url = new URL("http://topics.test/api/chat/abort");
  const resp = (await router(new Request(url.toString(), {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionKey }),
  }), url, url.pathname, "POST")) as Response;
  const row = ctx.db.prepare("SELECT blocks, tool_calls FROM messages WHERE id = ?").get(turn.id) as Record<string, unknown> | null;
  return { resp, sent, row };
}

describe("POST /api/chat/abort: an open question panel is closed and announced", () => {
  for (const askerGone of [false, true]) {
    test(`asker ${askerGone ? "already gone" : "alive"}: the screens get a cancelled tool_result`, async () => {
      const { resp, sent } = await stopWithOpenQuestion(`topic:abort-q-${askerGone}`, { askerGone });
      expect(resp.status).toBe(200);
      const closing = sent.find((m) => m.type === "stream:tool_result" && m.toolCallId === "toolu_ask");
      expect(closing).toMatchObject({ status: "error", askEnded: "cancelled" });
    });
  }
});

describe("POST /api/chat/abort with no live turn: a question whose asker is gone is closed and announced", () => {
  test("the Stop cancels the orphaned panel on its row and tells the screens", async () => {
    const sessionKey = "topic:abort-q-orphan";
    const ctx = await createTestAppContext();
    const sent: Array<Record<string, unknown>> = [];
    const original = ctx.broadcastToAll;
    ctx.broadcastToAll = (m) => { sent.push(m as unknown as Record<string, unknown>); return original(m); };
    ctx.saveSingleTopic({
      id: `t-${sessionKey}`, name: "stop", slug: "stop", parentId: null, links: [], sessionKey,
      color: "#5865f2", icon: "MessageSquare", createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(), archived: false, provider: "openai",
    } as Topic);
    const router = createTopicsRouter(ctx);
    ctx.appendLocalMessage(sessionKey, "user", "chiedimi qualcosa");
    const turn = ctx.createPartialMessage(sessionKey, "assistant");
    ctx.addToolCallToLastMessage(sessionKey, {
      id: "toolu_ask", name: "ask_user_question", args: { questions: SCHEMA.questions }, status: "running", startedAt: Date.now(),
    } as ToolCall);
    ctx.updateToolCallFields(sessionKey, "toolu_ask", {
      status: "waiting_for_input", userInputSchema: SCHEMA, askerGone: true,
    } as never, { rowId: turn.id });
    // The turn that asked is over: no live stream.
    const url = new URL("http://topics.test/api/chat/abort");
    const resp = (await router(new Request(url.toString(), {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionKey }),
    }), url, url.pathname, "POST")) as Response;
    expect(resp.status).toBe(200);
    const closing = sent.find((m) => m.type === "stream:tool_result" && m.toolCallId === "toolu_ask");
    expect(closing).toMatchObject({ status: "error", askEnded: "cancelled" });
    const raw = ctx.db.prepare("SELECT blocks, tool_calls FROM messages WHERE id = ?").get(turn.id) as Record<string, unknown>;
    const { decodeCol } = await import("../../shared/message-blob");
    expect(decodeCol(raw.blocks as never) ?? decodeCol(raw.tool_calls as never)).toContain('"askEnded":"cancelled"');
  });
});
