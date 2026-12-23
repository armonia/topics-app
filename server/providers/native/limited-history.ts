/**
 * How much history a chat with a list of tools (CHAT-FORK-06) carries when its
 * session is rebuilt from the rows (CHAT-FORK-07).
 *
 * Every other chat is brought back to a small size (`REHYDRATE_WINDOW_TOKENS`),
 * because it goes on for many turns and pays that history again at each one. A
 * limited chat is born to read a history and answer once: cut there, a
 * retrospective of a long chat only saw its last days (23/12: 14 copies out of
 * 14 at the limit; one of 1.78 million characters reviewed 11 days of 22).
 * It gets what the window of its model really holds.
 */
import { COMPACT_AT, compact, windowFor } from "./compaction";
import type { AgentMessage } from "./agent-loop";

/**
 * Characters per token of plain conversation in Italian, the densest language
 * measured: 2.1 to 2.3 on the answers without tools nor thinking of the live
 * database (23/12, Sonnet 5.5, Opus 5.5 and 5.6). The 4 of the estimate would
 * send twice what fits.
 */
const TEXT_CHARS_PER_TOKEN = 2.2;
/** With calls and results in it: the density measured in `history-rehydrate.ts`. */
const TOOL_CHARS_PER_TOKEN = 1.64;
/** Kept for the system prompt, the tools and the question. Past it there is still `1 - COMPACT_AT` of the window. */
const RESERVED_TOKENS = 20_000;

const density = (withTools: boolean) => (withTools ? TOOL_CHARS_PER_TOKEN : TEXT_CHARS_PER_TOKEN);

/** The characters of history that fit `model`, below the point where the running turn would compact them. */
export function limitedHistoryChars(model: string, withTools: boolean): number {
  return Math.floor((COMPACT_AT * windowFor(model) - RESERVED_TOKENS) * density(withTools));
}

export function fitLimitedHistory(messages: AgentMessage[], model: string): AgentMessage[] {
  const charsPerToken = density(messages.some((m) => typeof m.content !== "string"));
  return compact(messages, {
    windowTokens: windowFor(model), charsPerToken, overheadChars: RESERVED_TOKENS * charsPerToken,
    compactAt: COMPACT_AT, compactTo: COMPACT_AT,
  }).messages;
}
