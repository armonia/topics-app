/**
 * THE ANSWER OF A TURN NOBODY FOLLOWED REACHES ITS ROW (card b0fb391e).
 *
 * A detached native turn outlives the server. When its row is closed from
 * outside while it still runs (a restart's reattach leg ending, the stale
 * sweeper, the history cleanup), nobody follows it any more: it calls its
 * tools, writes its final text into its journal and ends. The next message
 * on the session adopts it (`adoptStrayTurn` in the native provider), and
 * until now only its CONVERSATION was adopted: the model had the final text
 * in its context, the row kept reasoning and tools and an empty `content`.
 * Seen on 18/12: 67e21b76, `closed-outside`, last block a successful tool,
 * and no row after it carrying the answer.
 *
 * So the adopted turn's final prose is written on its own row, the last turn
 * row of the session when that row was closed from outside, and only the part
 * the row does not already have (`missingFinalText`).
 */
import type { Database } from "bun:sqlite";
import type { ContentBlock, StoredMessage } from "../types";
import type { OutboundMessage } from "../../shared/ws-outbound";
import { missingFinalText } from "./final-text-tail";
import { threadChangedFrame } from "./boot-partial-sweep";

/** What a turn adopted after nobody followed it hands the server. */
export interface StrayAnswer {
  sessionKey: string;
  /** The final prose of the turn's conversation. */
  text: string;
  /** When the broker created the turn's store (epoch ms), when known. */
  startedAt?: number;
}

interface HistoryMessage { role?: unknown; content?: unknown }
interface HistoryBlock { type?: unknown; text?: unknown }

/**
 * The final prose of a turn's conversation: the text of its last assistant
 * message after its last tool call. Null when the conversation ends on a tool
 * result (the turn was cut before answering) or with no text.
 */
export function finalTextOfHistory(history: unknown): string | null {
  if (!Array.isArray(history) || history.length === 0) return null;
  const last = history[history.length - 1] as HistoryMessage | undefined;
  if (!last || last.role !== "assistant") return null;
  if (typeof last.content === "string") return last.content.trim() ? last.content : null;
  if (!Array.isArray(last.content)) return null;
  const blocks = last.content as HistoryBlock[];
  let from = 0;
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (blocks[i]?.type === "tool_use") { from = i + 1; break; }
  }
  const text = blocks.slice(from)
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string)
    .join("");
  return text.trim() ? text : null;
}

type Sink = (answer: StrayAnswer) => void;
let sink: Sink | null = null;

/** The chat route's hands: it owns the rows (`chat.ts`). */
export function setStrayAnswerSink(next: Sink | null): void {
  sink = next;
}

/** Hands an adopted turn's answer to the route. Never throws: the next turn must start whatever happens here. */
export function deliverStrayAnswer(answer: StrayAnswer): void {
  if (!sink || !answer.text.trim()) return;
  try { sink(answer); } catch (err) {
    console.warn(`[native] ${answer.sessionKey}: the answer of the turn nobody followed was not written:`, err instanceof Error ? err.message : err);
  }
}

/** What writing the answer needs from the server's context. */
export interface StrayAnswerContext {
  db: Database;
  getMessageById(id: string): StoredMessage | null;
  updateLastMessage(sessionKey: string, updates: Partial<StoredMessage>, opts?: { rowId?: string }): StoredMessage | null;
  getTopicBySessionKey?(sessionKey: string): { id: string } | null | undefined;
  broadcastToAll?(msg: OutboundMessage): void;
}

/** End reasons of a row whose turn may have gone on without the server. */
const CLOSED_WHILE_ALIVE = new Set(["closed-outside", "cut-by-restart"]);

/**
 * Writes the adopted turn's missing final text on its row. Returns the row id
 * written, or null when nothing was: no row closed from outside, a store
 * older than that row (a turn before it), or a row that already has the text.
 *
 * The row is the session's last TURN row: open rows (the turn starting now)
 * and reports written whole after it (`done` with no latency) are skipped. A
 * turn that finished after it (`done` with latency) or a Stop (`stopped`)
 * is not a row closed from outside, and is left alone.
 */
export function writeStrayAnswer(ctx: StrayAnswerContext, answer: StrayAnswer): string | null {
  const row = ctx.db.query(
    `SELECT id, timestamp, end_reason FROM messages
       WHERE session_key = ? AND role = 'assistant' AND COALESCE(partial, 0) = 0
         AND (latency_ms IS NOT NULL OR COALESCE(end_reason, '') <> 'done')
       ORDER BY sort_order DESC LIMIT 1`,
  ).get(answer.sessionKey) as { id: string; timestamp: string | null; end_reason: string | null } | null;
  if (!row || !CLOSED_WHILE_ALIVE.has(String(row.end_reason ?? ""))) return null;
  const rowSince = Date.parse(String(row.timestamp ?? ""));
  if (typeof answer.startedAt === "number" && Number.isFinite(rowSince) && answer.startedAt < rowSince) return null;
  const msg = ctx.getMessageById(row.id);
  if (!msg) return null;
  const blocks: ContentBlock[] = Array.isArray(msg.blocks) ? structuredClone(msg.blocks) : [];
  const content = msg.content ?? "";
  const extra = missingFinalText(content, blocks, answer.text);
  if (!extra) return null;
  const last = blocks[blocks.length - 1];
  if (last && last.kind === "text") last.text += extra;
  else blocks.push({ kind: "text", text: extra });
  ctx.updateLastMessage(answer.sessionKey, { content: content + extra, blocks }, { rowId: row.id });
  console.log(`[native] ${answer.sessionKey}: the turn nobody followed ended with an answer, written on its row ${row.id} (${extra.length} chars)`);
  try {
    const topic = ctx.getTopicBySessionKey?.(answer.sessionKey);
    if (topic) ctx.broadcastToAll?.(threadChangedFrame(topic, answer.sessionKey));
  } catch { /* the row is written: a window reloading finds it */ }
  return row.id;
}
