#!/usr/bin/env bun
/**
 * A FAKE `codex exec --json` WHOSE TURN CALLS ONE TOOL AND THEN WRITES ITS
 * ANSWER (card d3013a9f).
 *
 * The coordinator's chat runs on Codex. Its turn of 18/12: an MCP
 * `create_task`, its result, then the answer, which Codex hands over whole in
 * one `agent_message` item right before the turn ends. With "hold-tool <file>"
 * in the prompt the tool stays open until that file exists, so a test can do
 * meanwhile what the real `create_task` does to the chat. `--version` answers
 * and exits, as the real binary does.
 */

// A module, not a global script: the other fakes in this folder declare the
// same top-level names, and the typecheck sees them all at once.
export {};

import { existsSync } from "node:fs";

if (process.argv.includes("--version")) {
  process.stdout.write("codex-cli 0.0.0-e2e\n");
  process.exit(0);
}

const FINAL_TEXT = "TOOL-THEN-TEXT: yes, and in part it already does. The card is on the board now.";

function out(o: unknown): void {
  process.stdout.write(JSON.stringify(o) + "\n");
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function turn(prompt: string): Promise<void> {
  const hold = /hold-tool (\S+)/.exec(prompt)?.[1];
  out({ type: "thread.started", thread_id: "fake-codex-tool-then-text" });
  out({ type: "turn.started" });
  const call = { id: "create1", type: "mcp_tool_call", server: "topics", tool: "create_task", arguments: { text: "Show the answer once" }, status: "in_progress" };
  out({ type: "item.started", item: call });
  await wait(300);
  if (hold) while (!existsSync(hold)) await wait(50);
  out({ type: "item.completed", item: { ...call, status: "completed", result: { content: [{ type: "text", text: "Task created: d3013a9f" }] }, error: null } });
  await wait(300);
  out({ type: "item.completed", item: { id: "msg1", type: "agent_message", text: FINAL_TEXT } });
  out({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 20 } });
  process.exit(0);
}

// The prompt arrives on stdin (or as the last argument).
let prompt = process.argv.slice(2).join(" ");
let started = false;
const go = () => { if (!started) { started = true; void turn(prompt); } };
process.stdin.on("data", (d: Buffer) => { prompt += d.toString(); });
process.stdin.on("end", go);
setTimeout(go, 1_000);
