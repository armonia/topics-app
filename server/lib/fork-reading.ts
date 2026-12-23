/**
 * A branch made to be read by a model with few tools (CHAT-FORK-07): only one
 * period of the original, only what was said, and no more than fits the model.
 *
 * What does not fit is left out HERE, not when the turn starts: so the branch
 * holds exactly what the model reads, and whoever asked for it is told from
 * which instant (`forkedFrom.historyFrom`).
 */
import type { StoredMessage } from "../types";
import { toolCallResultText } from "../../shared/lean-tool-call";
import { isBlankForApi } from "../providers/native/blank-text";
import { limitedHistoryChars } from "../providers/native/limited-history";

export interface ForkReading {
  from: number | null;
  until: number | null;
  textOnly: boolean;
}

/** An instant with its zone: without one it would mean the zone of whoever reads it. */
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

function instant(raw: unknown): number | null | undefined {
  if (raw === undefined || raw === null) return null;
  const at = typeof raw === "string" && INSTANT.test(raw) ? Date.parse(raw) : NaN;
  return Number.isNaN(at) ? undefined : at;
}

/** The three fields of a request: null when none is there, a refusal when one is wrong. */
export function requestedReading(
  body: { from?: unknown; until?: unknown; textOnly?: unknown } | null | undefined,
  limited: boolean,
): ForkReading | null | { error: string; code: string } {
  const { from: rawFrom, until: rawUntil, textOnly } = body ?? {};
  if ([rawFrom, rawUntil, textOnly].every((v) => v === undefined || v === null)) return null;
  if (!limited) return { error: "from, until and textOnly need a list of tools", code: "tools_required" };
  if (textOnly !== undefined && textOnly !== null && typeof textOnly !== "boolean") {
    return { error: "textOnly must be true or false", code: "invalid_text_only" };
  }
  const from = instant(rawFrom);
  const until = instant(rawUntil);
  if (from === undefined || until === undefined || (from !== null && until !== null && from > until)) {
    return { error: "from and until must be ISO instants with a zone, the first not after the second", code: "invalid_period" };
  }
  return { from, until, textOnly: textOnly === true };
}

const onlyText = (row: StoredMessage): StoredMessage =>
  ({ ...row, toolCalls: undefined, blocks: undefined, thinking: undefined, media: undefined });

/** What a row weighs in the history of a turn, calls and results included. */
function weight(row: StoredMessage): number {
  const calls = Array.isArray(row.toolCalls) ? row.toolCalls : [];
  return calls.reduce((n, c) => n + JSON.stringify(c.args ?? {}).length + (toolCallResultText(c)?.length ?? 0), row.content.length + 2);
}

/** The rows of the branch, and the instant they start from when some did not fit. Empty = nothing to read in there. */
export function rowsToRead(thread: readonly StoredMessage[], ask: ForkReading, model: string): { rows: StoredMessage[]; cutAt: string | null } {
  const inside = thread.filter((row) => {
    const at = Date.parse(row.timestamp);
    return !row.partial && (ask.from === null || at >= ask.from) && (ask.until === null || at <= ask.until);
  });
  const wanted = ask.textOnly ? inside.map(onlyText).filter((row) => !isBlankForApi(row.content)) : inside;
  // A history opens with a person: an answer without its question says nothing, and the API refuses it.
  const opening = (rows: StoredMessage[]) => {
    const at = rows.findIndex((row) => row.role === "user");
    return at < 0 ? [] : rows.slice(at);
  };
  const all = opening(wanted);
  let room = limitedHistoryChars(model, all.some((row) => row.toolCalls?.length));
  let first = all.length;
  while (first > 0 && (room -= weight(all[first - 1])) >= 0) first--;
  if (first === 0) return { rows: all, cutAt: null };
  const rows = opening(all.slice(first));
  return { rows, cutAt: rows[0]?.timestamp ?? null };
}
