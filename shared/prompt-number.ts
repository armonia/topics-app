/**
 * THE NUMBER OF A PROMPT: «this is the 50th thing I asked in this chat».
 *
 * Counted on the WHOLE active thread, on the server, because the client often
 * holds only its tail (`shared/history-paging.ts`): a count done there would
 * say «3» on what is really the 50th prompt. Only what the PERSON typed counts:
 * the goal loop's continuation, its stop line and the board's envelope are
 * rows the machine wrote (see `server/lib/user-row-marks.ts`), and the
 * gateway's context envelope is not a prompt either.
 */
import type { ContentBlock } from "./types";

/** The block kinds that mark a row as written by the machine, not a person or
 *  the model. Twin of `isMachineRow` on the client. */
export const MACHINE_ROW_KINDS = ["goal-nudge", "hook-nudge", "goal-stop", "dispatched-envelope", "machine-stop", "background-notice", "process-exit", "subagent-result", "scheduled-job", "card-born", "request-audit"] as const;

/** Does a row carry one of those marks? Blocks as parsed JSON. */
export function hasMachineMark(blocks: readonly { kind?: unknown }[] | null | undefined): boolean {
  return Array.isArray(blocks) && blocks.some((b) => (MACHINE_ROW_KINDS as readonly unknown[]).includes(b?.kind));
}

/**
 * The same rule as SQL, for readers that do not load `blocks` (lean reads, the
 * sidebar previews). `encodeCol` (`shared/message-blob.ts`) never compresses a
 * value that carries one of these marks, so a `LIKE` reads them and a
 * compressed blob is a real turn.
 *
 * The `typeof` guard says that in SQL. Without it the six `LIKE`s scanned every
 * zstd blob byte by byte (assistant rows up to 789 KB) for a match that cannot
 * exist: the archived sidebar previews read 11,950 pages instead of 2,872.
 */
export const MACHINE_ROW_SQL = `(typeof(blocks) = 'text' AND (${MACHINE_ROW_KINDS.map((k) => `blocks LIKE '%"kind":"${k}"%'`).join(" OR ")}))`;

/**
 * The line a chat gets when its request becomes a card (`services/card-origin-notice.ts`).
 * It is written while the turn that opened the card still runs, so it sits under
 * that turn's report: the readers of a chat's last words step over it.
 */
export const CARD_NOTICE_SQL = `(typeof(blocks) = 'text' AND blocks LIKE '%"kind":"card-born"%')`;

/** The line the request check writes in a chat it leaves open (`services/request-audit.ts`), whatever ended its row. */
export const AUDIT_NOTICE_SQL = `(typeof(blocks) = 'text' AND blocks LIKE '%"kind":"request-audit"%')`;

/** The gateway's context envelope: a user-role row that is not a prompt (exported for the SQL twin of this test). */
export const CONTEXT_PREFIX = "[Chat messages since your last reply";

/**
 * How a user-role row nobody typed and nobody marked opens: the envelope above,
 * the server's own continuations and its board's. Whole sentences, not words, so
 * a person who writes about them is still counted. Who writes from outside with
 * an agent's credential, or `fromAgent: true` on `POST /api/chat`, gets the
 * `agent-message` mark and needs no sentence here.
 */
export const MACHINE_TEXT_PREFIXES: readonly string[] = [
  CONTEXT_PREFIX,
  "[Topics] The server restarted in the middle of your previous turn.",
  "[Topics] Your previous turn was cut by an error before it finished.",
  "Interrupted again (resume #",
  "LAST TURN on `",
  "<system-reminder>",
];

export const opensLikeMachine = (content: string): boolean => MACHINE_TEXT_PREFIXES.some((p) => content.startsWith(p));

/** A row another session wrote (an agent, a channel): shown as a message, but not the person's. */
export const isAgentBlock = (b: { kind?: unknown; byAgent?: unknown; route?: unknown }): boolean =>
  b.kind === "agent-message" || (b.kind === "steered" && (b.byAgent === true || !!b.route));

/** The rows `isPersonPrompt` refuses by their blocks, as SQL (same guard as `MACHINE_ROW_SQL`). */
export const NOT_PERSON_ROW_SQL = `(${MACHINE_ROW_SQL} OR (typeof(blocks) = 'text' AND (blocks LIKE '%"kind":"agent-message"%' OR (blocks LIKE '%"kind":"steered"%' AND (blocks LIKE '%"byAgent":true%' OR blocks LIKE '%"route":{%')))))`;

export interface NumberableMessage {
  id: string;
  role: string;
  content?: string | null;
  blocks?: readonly ContentBlock[] | null;
}

export function isPersonPrompt(m: NumberableMessage, machineIds?: ReadonlySet<string>): boolean {
  if (m.role !== "user") return false;
  if (machineIds?.has(m.id)) return false;
  if (opensLikeMachine(m.content ?? "")) return false;
  return !(m.blocks ?? []).some((b) => (MACHINE_ROW_KINDS as readonly string[]).includes(b.kind) || isAgentBlock(b));
}

/**
 * id -> 1-based number of each person prompt, in thread order. `machineIds`
 * serves readers whose rows came without `blocks`.
 */
export function promptNumbers(
  thread: readonly NumberableMessage[],
  machineIds?: ReadonlySet<string>,
): Map<string, number> {
  const out = new Map<string, number>();
  let n = 0;
  for (const m of thread) if (isPersonPrompt(m, machineIds)) out.set(m.id, ++n);
  return out;
}
