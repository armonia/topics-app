/**
 * Which row the answer of a turn nobody followed goes on, and what of it
 * (card b0fb391e). The whole path, broker included, is in
 * `routes/chat.stray-turn-answer.test.ts`.
 *
 * @covers CHAT-PERSIST-03
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { finalTextOfHistory, writeStrayAnswer } from "./stray-turn-answer";
import type { AppContext, ContentBlock } from "../types";

const ROOT = testTmpDir("stray-turn-answer");
let ctx: AppContext;
beforeAll(async () => {
  setupTestDataDir(join(ROOT, "data"));
  ctx = await createTestAppContext();
});
afterAll(() => cleanupTestDataDir(ROOT));

const tool = { kind: "tool", toolCall: { id: "t1", name: "bash", status: "success" } } as unknown as ContentBlock;

function closedRow(sk: string, endReason: string | null, opts: { content?: string; blocks?: ContentBlock[]; latency?: number } = {}): { id: string; since: number } {
  ctx.appendLocalMessage(sk, "user", "question");
  ctx.appendLocalMessage(sk, "assistant", "");
  const row = ctx.db.query("SELECT id, timestamp FROM messages WHERE session_key = ? AND role = 'assistant' ORDER BY sort_order DESC LIMIT 1").get(sk) as { id: string; timestamp: string };
  ctx.updateLastMessage(sk, { content: opts.content ?? "", blocks: opts.blocks ?? [tool] }, { rowId: row.id });
  ctx.db.run("UPDATE messages SET partial = 0, end_reason = ?, latency_ms = ? WHERE id = ?", [endReason, opts.latency ?? null, row.id]);
  return { id: row.id, since: Date.parse(row.timestamp) };
}

describe("finalTextOfHistory", () => {
  test("the text after the last tool call of the last assistant message", () => {
    expect(finalTextOfHistory([
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "text", text: "Looking." }, { type: "tool_use", id: "a" }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "a" }] },
      { role: "assistant", content: [{ type: "thinking", thinking: "x" }, { type: "text", text: "Done." }] },
    ])).toBe("Done.");
    expect(finalTextOfHistory([{ role: "assistant", content: "Plain." }])).toBe("Plain.");
  });

  test("none when the conversation ends on a tool result, a tool call or no text", () => {
    expect(finalTextOfHistory([{ role: "user", content: [{ type: "tool_result" }] }])).toBeNull();
    expect(finalTextOfHistory([{ role: "assistant", content: [{ type: "text", text: "a" }, { type: "tool_use" }] }])).toBeNull();
    expect(finalTextOfHistory([{ role: "assistant", content: [{ type: "thinking", thinking: "x" }] }])).toBeNull();
    expect(finalTextOfHistory(undefined)).toBeNull();
  });
});

describe("writeStrayAnswer", () => {
  test("a row closed from outside gets the text in content and blocks, once", () => {
    const sk = "topic:stray-unit-a";
    const row = closedRow(sk, "closed-outside");
    expect(writeStrayAnswer(ctx, { sessionKey: sk, text: "Answer.", startedAt: row.since + 1 })).toBe(row.id);
    expect(writeStrayAnswer(ctx, { sessionKey: sk, text: "Answer.", startedAt: row.since + 1 })).toBeNull();
    const m = ctx.getMessageById(row.id)!;
    expect(m.content).toBe("Answer.");
    expect(m.blocks?.at(-1)).toEqual({ kind: "text", text: "Answer." });
    expect(m.blocks?.filter((b) => b.kind === "text")).toHaveLength(1);
  });

  test("a store older than the row is a turn before it: nothing is written", () => {
    const sk = "topic:stray-unit-b";
    const row = closedRow(sk, "closed-outside");
    expect(writeStrayAnswer(ctx, { sessionKey: sk, text: "Old.", startedAt: row.since - 60_000 })).toBeNull();
    expect(ctx.getMessageById(row.id)!.content).toBe("");
  });

  test("a finished or stopped turn row is left alone", () => {
    for (const [sk, reason, latency] of [["topic:stray-unit-c", "done", 1200], ["topic:stray-unit-d", "stopped", undefined]] as const) {
      const row = closedRow(sk, reason, { latency });
      expect(writeStrayAnswer(ctx, { sessionKey: sk, text: "No." })).toBeNull();
      expect(ctx.getMessageById(row.id)!.content).toBe("");
    }
  });

  test("a report written whole after the turn's row is skipped: the text goes on the turn's row", () => {
    const sk = "topic:stray-unit-e";
    const row = closedRow(sk, "closed-outside");
    ctx.appendLocalMessage(sk, "assistant", "Sub-agent report.");
    ctx.db.run("UPDATE messages SET partial = 0, end_reason = 'done', latency_ms = NULL WHERE session_key = ? AND content = 'Sub-agent report.'", [sk]);
    expect(writeStrayAnswer(ctx, { sessionKey: sk, text: "Answer." })).toBe(row.id);
  });
});
