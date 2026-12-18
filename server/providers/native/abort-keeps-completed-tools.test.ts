/**
 * A STOP MID TOOL LOOP DOES NOT UNDO THE CALLS THAT ALREADY RAN.
 *
 * Observed on 2026-12-15, topic:a8e641bb (native engine, detached turns): one
 * assistant message asked for 9 `google_call` writes, run one at a time. Calls
 * 1-3 succeeded (two calendar deletes and a patch), call 4 was waiting for a
 * confirmation when the person typed a new message, which aborted the turn.
 * The next turn re-issued all 9 from the start: the repeated delete failed with
 * Google's "Resource has been deleted", proof the first one had gone through.
 *
 * The mechanism, on the live path (no restart): the loop pushes the assistant
 * message with every `tool_use` before running them, and collects their results
 * in a local array that joins the history only when the round completes. The
 * abort exit after a tool returned without it, so the session kept a message
 * whose calls had no answer, and the next `sendChat` repair
 * (`pruneDanglingToolUses`) removed every one of them: the model never saw that
 * it had already done three writes. The detached turn host returns the same
 * array in its `end`, so it lost them the same way.
 *
 * No network: a fake fresh token under a scratch HOME, `fetch` answering with
 * canned SSE rounds. Two reads stand for the calls that completed, a `sleep 30`
 * for the one parked when the Stop arrives, and a fourth call never starts.
 * @covers RT-01, RT-04
 */
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { NativeProvider } from "./provider";
import type { StreamHandler } from "../types";
import type { TurnEndInfo } from "../stop-reason";

const REAL_HOME = process.env.HOME;
const realFetch = globalThis.fetch;
let home: string;
let workspace: string;

function sse(events: unknown[]): string {
  return events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
}

function toolUse(index: number, id: string, name: string, input: Record<string, unknown>): unknown[] {
  return [
    { type: "content_block_start", index, content_block: { type: "tool_use", id, name, input: {} } },
    { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } },
    { type: "content_block_stop", index },
  ];
}

/** One round, four calls: two that finish, one that parks, one that never starts. */
const roundWithFourCalls = sse([
  { type: "message_start", message: { usage: { input_tokens: 10 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "four writes, one at a time" } },
  { type: "content_block_stop", index: 0 },
  ...toolUse(1, "tu_done_1", "read_file", { path: "one.txt" }),
  ...toolUse(2, "tu_done_2", "read_file", { path: "two.txt" }),
  ...toolUse(3, "tu_parked", "bash", { command: "sleep 30" }),
  ...toolUse(4, "tu_never", "read_file", { path: "one.txt" }),
  { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 4 } },
]);

const finalRound = sse([
  { type: "message_start", message: { usage: { input_tokens: 10 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
]);

type ApiBlock = { type: string; id?: string; tool_use_id?: string; content?: unknown; is_error?: boolean; text?: string };
type ApiMessage = { role: string; content: string | ApiBlock[] };

function blocks(m: ApiMessage | undefined): ApiBlock[] {
  return m && typeof m.content !== "string" ? m.content : [];
}

/** Every `tool_use` must be answered by a `tool_result` in the message right after it. */
function danglingToolUses(messages: ApiMessage[]): string[] {
  const dangling: string[] = [];
  messages.forEach((m, i) => {
    if (m.role !== "assistant") return;
    const answered = new Set(blocks(messages[i + 1]).filter((b) => b.type === "tool_result").map((b) => b.tool_use_id));
    for (const b of blocks(m)) if (b.type === "tool_use" && !answered.has(b.id)) dangling.push(b.id ?? "?");
  });
  return dangling;
}

interface Spy extends StreamHandler {
  events: string[];
  ends: TurnEndInfo[];
}

function spy(): Spy {
  const events: string[] = [];
  const ends: TurnEndInfo[] = [];
  return {
    events,
    ends,
    onTextDelta: () => {},
    onToolStart: () => {},
    onToolResult: () => {},
    onDone: (m) => { events.push("done"); if (m?.turnEnd) ends.push(m.turnEnd); },
    onError: () => { events.push("error"); },
    onAborted: (m) => { events.push("aborted"); if (m?.turnEnd) ends.push(m.turnEnd); },
  };
}

describe("a person's Stop in the middle of a round of tool calls", () => {
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "native-abort-tools-home-"));
    workspace = mkdtempSync(join(tmpdir(), "native-abort-tools-ws-"));
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(
      join(home, ".claude", ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "fake-but-fresh", refreshToken: "r", expiresAt: Date.now() + 3_600_000 } }),
    );
    writeFileSync(join(workspace, "one.txt"), "FIRST-WRITE-DONE\n");
    writeFileSync(join(workspace, "two.txt"), "SECOND-WRITE-DONE\n");
    process.env.HOME = home;
  });

  afterAll(() => {
    globalThis.fetch = realFetch;
    if (REAL_HOME === undefined) delete process.env.HOME; else process.env.HOME = REAL_HOME;
    for (const d of [home, workspace]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* scratch */ } }
  });

  test("the next turn's model sees the calls that already ran, with their results", async () => {
    const SK = "topic:abort-keeps-tools";
    const bodies: ApiMessage[][] = [];
    globalThis.fetch = (async (url: unknown, init?: { body?: string }) => {
      if (!String(url).includes("/v1/messages")) return new Response("{}", { status: 200 });
      bodies.push(JSON.parse(String(init?.body ?? "{}")).messages as ApiMessage[]);
      return new Response(bodies.length === 1 ? roundWithFourCalls : finalRound, { status: 200 });
    }) as unknown as typeof fetch;

    const provider = new NativeProvider({ type: "native", defaultWorkspace: workspace, model: "claude-haiku-4-5-20251001" });
    const first = spy();
    // The Stop lands while the third call runs, as the new message did on call 4.
    first.onToolExecStart = (id) => {
      if (id === "tu_parked") setTimeout(() => { void provider.abort(SK, undefined, "user"); }, 100);
    };
    await provider.sendChat(SK, "do the four writes", first);
    expect(first.events).toEqual(["aborted"]);
    expect(first.ends[0]).toEqual({ end: "cancelled", cause: "user" });

    const second = spy();
    await provider.sendChat(SK, "going back restarts from slide zero", second);
    expect(second.events).toEqual(["done"]);

    const sent = bodies[1] ?? [];
    // 1. A request the API accepts.
    expect(danglingToolUses(sent)).toEqual([]);
    // 2. THE POINT: the calls that ran are in the history, with what they returned.
    const uses = sent.flatMap(blocks).filter((b) => b.type === "tool_use").map((b) => b.id);
    const results = new Map(sent.flatMap(blocks).filter((b) => b.type === "tool_result").map((b) => [b.tool_use_id, b] as const));
    expect(uses).toContain("tu_done_1");
    expect(uses).toContain("tu_done_2");
    expect(JSON.stringify(results.get("tu_done_1")?.content)).toContain("FIRST-WRITE-DONE");
    expect(JSON.stringify(results.get("tu_done_2")?.content)).toContain("SECOND-WRITE-DONE");
    // 3. The parked call comes back as what it was, interrupted: never as a success.
    expect(results.get("tu_parked")?.is_error).toBe(true);
    // 4. The call that never started gets no invented answer: it is pruned (RT-04).
    expect(uses).not.toContain("tu_never");
    // 5. The person's new words close the request, after the results.
    const last = sent[sent.length - 1];
    expect(last?.role).toBe("user");
    expect(JSON.stringify(last?.content)).toContain("slide zero");
  });
});
