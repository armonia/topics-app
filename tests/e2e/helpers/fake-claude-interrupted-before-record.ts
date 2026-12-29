#!/usr/bin/env bun
/**
 * A FAKE CLI THAT KEEPS ITS MEMORY IN A TRANSCRIPT, LIKE THE REAL ONE.
 *
 * Recorded with Claude Code 2.1.358 on 29/12/2026 in stream-json mode, against
 * a fake Messages API:
 *  · interrupted after it took a message but before it recorded it (a
 *    `UserPromptSubmit` hook that did not return), the transcript holds only
 *    "[Request interrupted by user]": `--resume` then SUCCEEDS with no memory
 *    of that message;
 *  · interrupted before that (hooks or MCP still starting), there is no
 *    transcript, and `--resume` answers with an error `result` and exits 1.
 *
 * The transcript goes under the home named in `transcript-home` beside this
 * script: the one the server reads it from.
 *
 * A message containing "BLOCK-HOOK" hangs the first way, "BLOCK-START" the
 * second. Any other message is answered, and what the model would have been
 * sent (every recorded user message, then this one) is appended to
 * `$HOME/requests.jsonl`.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, join } from "path";

const flag = (name: string) => {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
};
const resumed = flag("--resume");
const sessionId = resumed ?? flag("--session-id") ?? "no-session";
const home = process.env.HOME ?? "/tmp";
const transcriptHome = readFileSync(join(dirname(process.argv[1]!), "transcript-home"), "utf8");
const transcript = join(transcriptHome, ".claude", "projects", process.cwd().replace(/[^A-Za-z0-9]/g, "-"), `${sessionId}.jsonl`);
let blocked: "hook" | "start" | null = null;

function out(o: unknown): void {
  process.stdout.write(JSON.stringify(o) + "\n");
}

function record(type: "user" | "assistant", content: unknown, model?: string): void {
  mkdirSync(dirname(transcript), { recursive: true });
  appendFileSync(transcript, JSON.stringify({ type, message: { role: type, content, ...(model ? { model } : {}) } }) + "\n");
}

function recordedUserMessages(): string[] {
  if (!existsSync(transcript)) return [];
  return readFileSync(transcript, "utf8").split("\n").filter(Boolean)
    .map((l) => JSON.parse(l) as { type: string; message: { content: string } })
    .filter((e) => e.type === "user")
    .map((e) => e.message.content);
}

process.on("SIGINT", () => {
  if (blocked === "hook") {
    mkdirSync(dirname(transcript), { recursive: true });
    writeFileSync(transcript, "");
    record("user", "[Request interrupted by user]");
    out({ type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0, session_id: sessionId, result: "" });
  }
  setTimeout(() => process.exit(0), 100);
});

/** `text` is everything in the message, `typed` what follows the recap, which quotes old messages. */
function receive(text: string, typed: string): void {
  if (resumed && !existsSync(transcript)) {
    const miss = `No conversation found with session ID: ${sessionId}`;
    out({ type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0, session_id: sessionId, errors: [miss] });
    process.stderr.write(miss + "\n");
    process.exit(1);
  }
  if (typed.includes("BLOCK-HOOK") || typed.includes("BLOCK-START")) {
    blocked = typed.includes("BLOCK-HOOK") ? "hook" : "start";
    writeFileSync(join(home, `blocked-${sessionId}`), "");
    return;
  }
  appendFileSync(join(home, "requests.jsonl"), JSON.stringify([...recordedUserMessages(), text]) + "\n");
  record("user", text);
  record("assistant", [{ type: "text", text: "ok" }], "claude-finto");
  out({ type: "system", subtype: "init", session_id: sessionId, model: "claude-finto", tools: [], fast_mode_state: "off" });
  out({
    type: "assistant",
    session_id: sessionId,
    message: { role: "assistant", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 }, model: "claude-finto" },
  });
  out({ type: "result", subtype: "success", is_error: false, num_turns: 1, stop_reason: "end_turn", session_id: sessionId, result: "ok", duration_ms: 1, total_cost_usd: 0 });
}

let pending = "";
process.stdin.on("data", (chunk: Buffer) => {
  pending += chunk.toString();
  let nl: number;
  while ((nl = pending.indexOf("\n")) >= 0) {
    const line = pending.slice(0, nl).trim();
    pending = pending.slice(nl + 1);
    if (!line) continue;
    const content = (JSON.parse(line) as { message?: { content?: unknown } }).message?.content;
    if (typeof content === "string") receive(content, content.split("</conversation_recap>\n").at(-1)!);
    else if (Array.isArray(content)) {
      const texts = (content as { text?: string }[]).map((b) => b.text ?? "");
      receive(texts.join("\n"), texts.at(-1) ?? "");
    }
  }
});

process.stdin.on("end", () => process.exit(0));
