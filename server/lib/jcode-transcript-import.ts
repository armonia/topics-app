/**
 * jcode-transcript-import.ts: rebuild chat messages from a jcode session
 * journal (`~/.jcode/sessions/<id>.journal.jsonl`).
 *
 * The journal is one JSON object per line: a `meta` line (session facts) and
 * lines that carry messages, either one (`message`) or several (`messages`).
 * A message is `{ role, content, timestamp? }` where `content` is a string or
 * Anthropic-style blocks (`text`, `thinking`, `tool_use`, `tool_result`).
 * Same output shape as `claude-transcript-import`, so both land in the same
 * `messages` table. PURE: string in, StoredMessage[] out.
 */
import type { StoredMessage } from "../types";
import type { ToolCall } from "../../shared/types";

interface RawMessage {
  role?: string;
  content?: unknown;
  timestamp?: string;
  created_at?: string;
}

/** Plain text of a tool_result `content` (string or array of blocks). */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (b && typeof b === "object" && typeof (b as any).text === "string" ? (b as any).text : ""))
    .filter(Boolean)
    .join("\n");
}

/** The messages one journal line carries, in order. */
function messagesOf(entry: Record<string, unknown>): RawMessage[] {
  if (Array.isArray(entry.messages)) return entry.messages.filter((m) => m && typeof m === "object") as RawMessage[];
  if (entry.message && typeof entry.message === "object") return [entry.message as RawMessage];
  if (typeof entry.role === "string") return [entry as RawMessage];
  return [];
}

export function parseJcodeJournal(text: string, opts?: { parentId?: string | null }): StoredMessage[] {
  const out: StoredMessage[] = [];
  const pending = new Map<string, ToolCall>();
  const seen = new Set<string>();
  const parentOf = () => (out.length ? out[out.length - 1]!.id : (opts?.parentId ?? null));

  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== "{") continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    for (const msg of messagesOf(entry)) {
      // A journal can repeat a message when a turn is rewritten: keep the first.
      const mid = typeof (msg as any).id === "string" ? ((msg as any).id as string) : "";
      if (mid) {
        if (seen.has(mid)) continue;
        seen.add(mid);
      }
      const ts = msg.timestamp ?? msg.created_at ?? new Date(0).toISOString();
      const content = msg.content;
      let body = "";
      let thinking = "";
      const toolCalls: ToolCall[] = [];
      if (typeof content === "string") {
        body = content;
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== "object") continue;
          const b = block as any;
          if (b.type === "text" && typeof b.text === "string") body += b.text;
          else if (b.type === "thinking" && typeof b.thinking === "string") thinking += (thinking ? "\n\n" : "") + b.thinking;
          else if (b.type === "tool_use" && typeof b.id === "string") {
            const tc: ToolCall = { id: b.id, name: typeof b.name === "string" ? b.name : "tool", args: b.input && typeof b.input === "object" ? b.input : {}, status: "success" };
            toolCalls.push(tc);
            pending.set(b.id, tc);
          } else if (b.type === "tool_result" && typeof b.tool_use_id === "string") {
            const tc = pending.get(b.tool_use_id);
            if (tc) {
              const res = resultText(b.content);
              if (b.is_error) tc.error = res || "error";
              else tc.result = res;
              tc.status = b.is_error ? "error" : "success";
              pending.delete(b.tool_use_id);
            }
          }
        }
      }
      if (msg.role === "assistant") {
        if (!body && !thinking && !toolCalls.length) continue;
        out.push({ id: crypto.randomUUID(), role: "assistant", content: body, thinking: thinking || undefined, toolCalls: toolCalls.length ? toolCalls : undefined, timestamp: ts, parentId: parentOf(), branchIndex: 0, endReason: "done" });
      } else if (msg.role === "user") {
        body = body.trim();
        if (!body) continue; // a pure tool_result carrier
        out.push({ id: crypto.randomUUID(), role: "user", content: body, timestamp: ts, parentId: parentOf(), branchIndex: 0 });
      }
    }
  }
  return out;
}
