/**
 * jcode-transcript-import.ts: rebuild chat messages from a jcode session
 * journal (`~/.jcode/sessions/<id>.journal.jsonl`).
 *
 * The journal is one JSON object per line: a `meta` line (session facts) and
 * lines that carry messages, either one (`message`) or several (`messages`).
 * A message is `{ role, content, timestamp? }` with Anthropic-style content, so
 * each one is rewritten as a Claude Code transcript line and handed to the
 * Claude importer: same rules, same output rows. PURE.
 */
import type { StoredMessage } from "../types";
import { parseTranscriptDelta } from "./claude-transcript-import";

function messagesOf(entry: Record<string, unknown>): Record<string, unknown>[] {
  if (Array.isArray(entry.messages)) return entry.messages.filter((m) => m && typeof m === "object");
  if (entry.message && typeof entry.message === "object") return [entry.message as Record<string, unknown>];
  if (typeof entry.role === "string") return [entry];
  return [];
}

export function parseJcodeJournal(text: string, opts?: { parentId?: string | null }): StoredMessage[] {
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const raw of text.split("\n")) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed[0] !== "{") continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    for (const msg of messagesOf(entry)) {
      if (msg.role !== "user" && msg.role !== "assistant") continue;
      // A journal can repeat a message when a turn is rewritten: keep the first.
      if (typeof msg.id === "string") {
        if (seen.has(msg.id)) continue;
        seen.add(msg.id);
      }
      const timestamp = msg.timestamp ?? msg.created_at;
      lines.push(JSON.stringify({ type: msg.role, timestamp, message: { role: msg.role, content: msg.content } }));
    }
  }
  return parseTranscriptDelta(lines.join("\n"), { parentId: opts?.parentId ?? null }).messages;
}
