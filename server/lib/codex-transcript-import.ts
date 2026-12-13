/**
 * codex-transcript-import.ts: rebuild chat messages from a Codex rollout
 * (`~/.codex/sessions/.../rollout-*.jsonl`). Each line is `{type, timestamp,
 * payload}`; the turns live in `response_item` lines: `message` (user or
 * assistant, content blocks `input_text` / `output_text`), `function_call`
 * and `function_call_output`. PURE, same output shape as the Claude importer.
 */
import type { StoredMessage } from "../types";
import type { ToolCall } from "../../shared/types";

/** Context Codex injects as a user message: not something the human typed. */
const INJECTED_PREFIXES = ["# AGENTS.md instructions", "<environment_context>", "<user_instructions>", "<turn_aborted>"];

function blockText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (b && typeof b === "object" && typeof (b as any).text === "string" ? (b as any).text : "")) // allow-any: untyped rollout JSON
    .join("");
}

export function parseCodexRollout(text: string, opts?: { parentId?: string | null }): StoredMessage[] {
  const out: StoredMessage[] = [];
  const pending = new Map<string, ToolCall>();
  const parentOf = () => (out.length ? out[out.length - 1]!.id : (opts?.parentId ?? null));

  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== "{") continue;
    let o: any; // allow-any: untyped rollout JSON
    try {
      o = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (o?.type !== "response_item" || !o.payload || typeof o.payload !== "object") continue;
    const p = o.payload;
    const ts = typeof o.timestamp === "string" ? o.timestamp : new Date(0).toISOString();

    if (p.type === "message" && (p.role === "user" || p.role === "assistant")) {
      const body = blockText(p.content).trim();
      if (!body) continue;
      if (p.role === "user") {
        if (INJECTED_PREFIXES.some((x) => body.startsWith(x))) continue;
        out.push({ id: crypto.randomUUID(), role: "user", content: body, timestamp: ts, parentId: parentOf(), branchIndex: 0 });
      } else {
        out.push({ id: crypto.randomUUID(), role: "assistant", content: body, timestamp: ts, parentId: parentOf(), branchIndex: 0, endReason: "done" });
      }
    } else if (p.type === "function_call" && typeof p.call_id === "string") {
      let args: Record<string, unknown> = {};
      try {
        const parsed = typeof p.arguments === "string" ? JSON.parse(p.arguments) : p.arguments;
        if (parsed && typeof parsed === "object") args = parsed;
      } catch { /* keep empty args */ }
      const tc: ToolCall = { id: p.call_id, name: typeof p.name === "string" ? p.name : "tool", args, status: "success" };
      pending.set(p.call_id, tc);
      out.push({ id: crypto.randomUUID(), role: "assistant", content: "", toolCalls: [tc], timestamp: ts, parentId: parentOf(), branchIndex: 0, endReason: "done" });
    } else if (p.type === "function_call_output" && typeof p.call_id === "string") {
      const tc = pending.get(p.call_id);
      if (tc) {
        tc.result = typeof p.output === "string" ? p.output : blockText(p.output);
        pending.delete(p.call_id);
      }
    }
  }
  return out;
}
