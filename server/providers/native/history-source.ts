/**
 * The glue between the app's message store and `configureNativeHistorySource`.
 *
 * Pulled out of `server.ts` so it can be tested against a real `AppContext`
 * instead of only through the module's side effects. The one decision that
 * matters lives here: `withBlocks: true`.
 *
 * `tool_calls` is left EMPTY on disk for a row that also carries `blocks`
 * (`toolCallsColumnForRow`, shared/lean-tool-call.ts) — the tool calls live
 * inside the timeline, and `rowToMessage` (server/utils.ts) only recovers them
 * from there when `withBlocks` is true. Loading with `withBlocks: false` reads
 * the tool_calls column cheaply, but that column is `'[]'` for almost every
 * native session: measured on the live database, 99,171 tool calls sit across
 * 626 of 633 native sessions, and every one of them lives in `blocks`. Skipping
 * blocks did not shrink the history that comes back after a restart or the
 * 15-minute idle eviction — it emptied it: a resumed agent saw its own
 * sentences and none of the files it had read or edited.
 */
import type { AppContext } from "../../types";
import type { PersistedTurn } from "./history-rehydrate";

export function nativeHistorySource(ctx: AppContext, sessionKey: string): PersistedTurn[] {
  return ctx.loadActiveThread(sessionKey, { withBlocks: true }).map((m) => ({
    role: m.role,
    content: typeof m.content === "string" ? m.content : String(m.content ?? ""),
    partial: (m as { partial?: number | boolean | null }).partial ?? null,
    toolCalls: m.toolCalls ?? null,
    id: m.id,
    steeredInto: steeredInto(m.blocks),
    blocks: m.blocks,
    timestamp: m.timestamp,
  }));
}

/**
 * The active thread with only what tells who wrote each row, for the person's
 * words read at every turn: the lean read plus the marks of the `user` rows. A
 * mark is stored as text at any size (`encodeCol`), so a blob carries none.
 */
export function nativePersonRows(ctx: AppContext, sessionKey: string): PersistedTurn[] {
  const marked = ctx.db.prepare(
    "SELECT id, blocks FROM messages WHERE session_key = ? AND role = 'user' AND typeof(blocks) = 'text'",
  ).all(sessionKey) as Array<{ id: string; blocks: string }>;
  const blocks = new Map(marked.map((r) => [r.id, parsedBlocks(r.blocks)]));
  return ctx.loadActiveThread(sessionKey, { withBlocks: false, withToolCalls: false }).map((m) => ({
    role: m.role,
    content: typeof m.content === "string" ? m.content : String(m.content ?? ""),
    id: m.id,
    blocks: blocks.get(m.id),
    timestamp: m.timestamp,
  }));
}

function parsedBlocks(text: string): unknown {
  try { return JSON.parse(text); } catch { return null; }
}

/** The turn a steered row joined (`steered` block, CHAT-QUEUE-08), or null. */
function steeredInto(blocks: unknown): string | null {
  if (!Array.isArray(blocks)) return null;
  const b = blocks.find((x) => (x as { kind?: unknown } | null)?.kind === "steered") as { into?: unknown } | undefined;
  return b && typeof b.into === "string" ? b.into : null;
}
