#!/usr/bin/env bun
/**
 * A FAKE CLI WHOSE TURN CALLS ONE TOOL AND THEN WRITES ITS ANSWER (card d3013a9f).
 *
 * The shape of the turn of 18/12 in the coordinator's chat: a `create_task`
 * call, its result, then the final text. Every line is what the real CLI
 * prints with `--include-partial-messages`: the `stream_event` frames of each
 * API call (message_start, content_block_start, the deltas, content_block_stop,
 * message_delta, message_stop), the `assistant` snapshot of each finished
 * block, and the `result` that closes the turn.
 *
 * "tool then text" is that turn; with "think" each API call opens with a
 * reasoning block, with "pre" a line of text comes before the tool, with
 * "slow" the answer takes seconds. "hold-tool <file>" keeps the tool open
 * until that file exists, so a test can do meanwhile what the real
 * `create_task` does to the chat. Any other message gets a plain answer.
 */

// A module, not a global script: the other fake CLIs in this folder declare
// the same top-level names, and the typecheck sees them all at once.
export {};

import { existsSync } from "node:fs";

const SESSION_ID = "00000000-0000-4000-8000-0000000d3013";
const MODEL = "claude-opus-4-5";
const FINAL_TEXT = "TOOL-THEN-TEXT: yes, and in part it already does. The card is on the board now.";

function out(o: unknown): void {
  process.stdout.write(JSON.stringify(o) + "\n");
}

const stream = (event: unknown) => out({ type: "stream_event", session_id: SESSION_ID, parent_tool_use_id: null, event });
const snapshot = (id: string, content: unknown[]) => out({ type: "assistant", session_id: SESSION_ID, parent_tool_use_id: null, message: { id, type: "message", role: "assistant", model: MODEL, content, usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The pause between two text deltas: "slow" in the prompt stretches the answer over seconds. */
let deltaMs = 40;

/** A thinking block at `index`, as the CLI prints it (its text only in the snapshot). */
async function thinkingBlock(id: string, index: number): Promise<void> {
  stream({ type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } });
  stream({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: "Weighing the answer." } });
  stream({ type: "content_block_delta", index, delta: { type: "signature_delta", signature: "c2ln" } });
  await wait(40);
  snapshot(id, [{ type: "thinking", thinking: "Weighing the answer.", signature: "c2ln" }]);
  stream({ type: "content_block_stop", index });
}

/** A text block at `index`, delta by delta, then its snapshot. */
async function textBlock(id: string, index: number, text: string): Promise<void> {
  stream({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
  for (let i = 0; i < text.length; i += 12) {
    stream({ type: "content_block_delta", index, delta: { type: "text_delta", text: text.slice(i, i + 12) } });
    await wait(deltaMs);
  }
  snapshot(id, [{ type: "text", text }]);
  stream({ type: "content_block_stop", index });
}

/** One API call that writes `text`, delta by delta, as the CLI prints it. */
async function textCall(id: string, text: string, think = false): Promise<void> {
  stream({ type: "message_start", message: { id, type: "message", role: "assistant", model: MODEL, content: [], usage: { input_tokens: 10, output_tokens: 1 } } });
  if (think) await thinkingBlock(id, 0);
  await textBlock(id, think ? 1 : 0, text);
  stream({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 20 } });
  stream({ type: "message_stop" });
}

/** Waits for `path` to exist, when there is one. */
async function until(path: string | undefined): Promise<void> {
  if (!path) return;
  while (!existsSync(path)) await wait(50);
}

async function toolThenText(think: boolean, pre: boolean, holdTool?: string): Promise<void> {
  const started = Date.now();
  out({ type: "system", subtype: "init", session_id: SESSION_ID, model: MODEL, tools: ["mcp__topics__create_task"], fast_mode_state: "off" });
  // First API call: the tool, its input streamed.
  const input = { title: "Show the answer once", description: "The chat draws the reply twice." };
  const json = JSON.stringify(input);
  stream({ type: "message_start", message: { id: "msg_call_1", type: "message", role: "assistant", model: MODEL, content: [], usage: { input_tokens: 10, output_tokens: 1 } } });
  let index = 0;
  if (think) await thinkingBlock("msg_call_1", index++);
  if (pre) await textBlock("msg_call_1", index++, "I open the card.");
  stream({ type: "content_block_start", index, content_block: { type: "tool_use", id: "toolu_create_task", name: "mcp__topics__create_task", input: {} } });
  for (let i = 0; i < json.length; i += 16) {
    stream({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: json.slice(i, i + 16) } });
    await wait(20);
  }
  snapshot("msg_call_1", [{ type: "tool_use", id: "toolu_create_task", name: "mcp__topics__create_task", input }]);
  stream({ type: "content_block_stop", index });
  stream({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 30 } });
  stream({ type: "message_stop" });
  await wait(300);
  await until(holdTool);
  out({ type: "user", session_id: SESSION_ID, parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_create_task", content: [{ type: "text", text: "Task created: d3013a9f" }] }] } });
  await wait(300);
  // Second API call: the answer.
  await textCall("msg_call_2", FINAL_TEXT, think);
  out({ type: "result", subtype: "success", is_error: false, num_turns: 2, stop_reason: "end_turn", session_id: SESSION_ID, result: FINAL_TEXT, duration_ms: Date.now() - started, total_cost_usd: 0.01, usage: { input_tokens: 20, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
}

async function plain(): Promise<void> {
  const started = Date.now();
  out({ type: "system", subtype: "init", session_id: SESSION_ID, model: MODEL, tools: [], fast_mode_state: "off" });
  await textCall("msg_plain", "PLAIN-ANSWER");
  out({ type: "result", subtype: "success", is_error: false, num_turns: 1, stop_reason: "end_turn", session_id: SESSION_ID, result: "PLAIN-ANSWER", duration_ms: Date.now() - started, total_cost_usd: 0 });
}

function textOf(line: string): string | null {
  try {
    const c = (JSON.parse(line) as { message?: { content?: unknown } })?.message?.content;
    if (typeof c === "string") return c;
    if (Array.isArray(c)) {
      return c.map((b) => {
        const block = b as { type?: string; text?: string } | null;
        return block?.type === "text" ? block.text ?? "" : "";
      }).join("");
    }
  } catch { /* not JSON: ignored */ }
  return null;
}

process.on("SIGINT", () => setTimeout(() => process.exit(0), 200));

let pending = "";
let queue: Promise<void> = Promise.resolve();
process.stdin.on("data", (chunk: Buffer) => {
  pending += chunk.toString();
  let nl: number;
  while ((nl = pending.indexOf("\n")) >= 0) {
    const line = pending.slice(0, nl).trim();
    pending = pending.slice(nl + 1);
    const text = line ? textOf(line) : null;
    if (text === null) continue;
    deltaMs = /\bslow\b/.test(text) ? 500 : 40;
    queue = queue.then(() => (/\btool then text\b/.test(text)
      ? toolThenText(/\bthink\b/.test(text), /\bpre\b/.test(text), /hold-tool (\S+)/.exec(text)?.[1])
      : plain()));
  }
});
