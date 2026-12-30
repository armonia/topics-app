/**
 * WHAT MARKS A `user` ROW AS SOMETHING NOBODY TYPED.
 *
 * Turns reach `POST /api/chat` wearing the person's role without being the
 * person: the goal continuation (a goal still open at the end of a turn buys
 * the next one, `services/goal-loop.ts`), the turn a user's `turn-end` hook
 * asks for (`services/hook-continuation.ts`) and the dispatcher's envelope (the
 * kickoff, the resume, the nudge a board task starts with). Both HAVE to be
 * `user` rows, because that is the only role a provider answers.
 *
 * Without a mark on the row the transcript shows the human saying words they
 * never wrote, in a bubble with an "edit" button on it. Measured on the live DB
 * on 2026-09-04: 2,301 unmarked `user` rows opening with one of the four
 * dispatcher envelopes, 437 of them with "LAST TURN on". `dispatched: true`
 * already travelled with the request, but it stopped at the push trigger and
 * never reached the table. The rows already written are marked by
 * `20260904190854-mark-dispatched-envelopes.sql`, which is the only reader
 * allowed to recognise an envelope by its text: everything else reads the
 * block.
 *
 * The rule lives here rather than inline in the route for the reason every
 * decision in that file eventually finds: the route is where it is APPLIED, not
 * where it is decided, and here it has a test that needs no HTTP.
 */

import { NOT_STEERED_ROW } from "./steered-row";
import type { ContentBlock } from "../types";
import type { MessageParty, MessageRoute, SubagentResultCard } from "../../shared/types";
import { decodeCol } from "../../shared/message-blob";
import { MACHINE_ROW_KINDS } from "../../shared/prompt-number";

export interface UserRowOrigin {
  /** The consecutive continuation number, when the goal loop bought this turn. */
  goalNudge?: unknown;
  /** The consecutive continuation number, when a `turn-end` hook asked for this turn (`services/hook-continuation.ts`). */
  hookNudge?: unknown;
  /** With `hookNudge`: which hook asked, and whether it is the declared end-of-work one. */
  hookAsker?: unknown;
  /** Set when this row is the one resume after our tool budget (`services/goal-continuation.ts`). */
  toolBudgetResume?: unknown;
  /** Who wrote and to whom, worked out by the server (`lib/message-route.ts`). Absent = a person wrote it, or a wake. */
  route?: MessageRoute;
  /** The cards whose outcome a wake reports. */
  cards?: MessageParty[];
  /** True when the board drives this turn (`runHeadlessTurn`). */
  dispatched?: boolean;
  /** A trusted channel says a person typed the message this dispatch relays. */
  byPerson?: boolean;
  /** The card comments this envelope delivers, when it is a resume. */
  commentIds?: unknown;
  /**
   * The marks on the chat's last user row, when this row is DECLARED a repeat of
   * it (`isRepeat`) and repeats it word for word (`repeatedRowMarks`). Retry and
   * the resume sweep resend the text alone, without the fields that marked it:
   * the copy is still the machine's words. Undeclared, the same words are a new
   * message by whoever sends them now: a person who typed «carry on» after an
   * agent had written it got a row signed by the agent. An envelope's copy left unmarked showed them as the
   * person's and let the machine stop line miss the turn that answered it
   * (fourth review of card 46617a7f); a wake's copy of a command's end read as
   * the person typing it, with an edit button (cross-review of tornata 2c).
   */
  repeats?: readonly ContentBlock[];
  /**
   * True when the boot or the resume sweep resends the row (a resume attempt),
   * false or absent when a person does (Retry). A person's copy of a nudge is
   * the person's turn: its nudge marks say `byPerson` (SUBAGENT-34).
   */
  resumed?: boolean;
  /** The command whose end this row reports (`lib/process-exit-wake.ts`). */
  processExit?: unknown;
  /** The outcome of a card this chat sent to work (`services/card-outcome-wake.ts`): the board's words, drawn as its envelope. */
  cardOutcome?: unknown;
  /** The sub-agent results this row wakes the chat with (`services/subagent-wake.ts`). */
  subagentResults?: unknown;
  /** Those cards are rows of the chat already (written during a provider hold): this row only wakes it. */
  subagentResultsShown?: unknown;
  /** This row is one occurrence's turn of a scheduled job (`server/schedule/agent-action.ts`): the chat's words, not a person's. */
  scheduledJob?: unknown;
}

const SUBAGENT_STATUSES = new Set(["completed", "failed", "stopped", "undelivered", "lost"]);

/** The well-formed cards of a `subagentResults` body field; anything else is dropped. */
function subagentCards(raw: unknown): SubagentResultCard[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((r): r is SubagentResultCard => {
    const c = r as Partial<SubagentResultCard> | null;
    return !!c && typeof c.agentId === "string" && typeof c.name === "string" && typeof c.turn === "number"
      && typeof c.status === "string" && SUBAGENT_STATUSES.has(c.status) && typeof c.text === "string";
  });
}

/**
 * What only the server says of a turn it opens by itself. A request from
 * outside that carries one of these would write a row signed by a sub-agent, a
 * card or a job that never spoke, so the route drops them from it.
 */
const SERVER_FIELDS = ["resumeRow", "goalNudge", "hookNudge", "toolBudgetResume", "processExit", "subagentResults", "subagentResultsShown", "cardOutcome", "scheduledJob"] as const;

export function dropServerFields(body: Record<string, unknown>): void {
  for (const field of SERVER_FIELDS) delete body[field];
}

/** Was this body built by the server? One from outside has lost these fields before anything keeps it. */
export function hasServerFields(body: Record<string, unknown>): boolean {
  return SERVER_FIELDS.some((field) => field in body);
}

/** Does the request say it sends the last message again: Retry (`retry`), or the resume sweep (`ripresa`, `resendOf`)? */
export function isRepeat(body: Record<string, unknown>, resumeAttempt: number): boolean {
  return body.retry === true || resumeAttempt > 0 || typeof body.resendOf === "string";
}

/** A copied mark loses the claim that its row is the wake itself. */
function withoutWake(mark: ContentBlock): ContentBlock {
  if ((mark.kind !== "process-exit" && mark.kind !== "subagent-result" && mark.kind !== "dispatched-envelope") || !("wake" in mark)) return mark;
  const { wake: _wake, ...rest } = mark;
  return rest as ContentBlock;
}

/**
 * The blocks to write ON the row, or `undefined` when the person really did
 * type it. `undefined` and not an empty array: an empty `blocks` column would
 * be a claim ("we looked, there is nothing") where the truth is that the row
 * needs no marking at all, and every row written before this existed carries
 * NULL there.
 */
export function userRowMarks(origin: UserRowOrigin): ContentBlock[] | undefined {
  const blocks: ContentBlock[] = [];
  // A number, and a positive one: `goalNudge: 0` is the loop saying it did not
  // buy anything, and marking that row would be inventing a continuation.
  if (typeof origin.goalNudge === "number" && origin.goalNudge > 0) {
    blocks.push({ kind: "goal-nudge", attempt: Math.floor(origin.goalNudge) });
  }
  // Same rule for the turn a user's `turn-end` hook asked for: its words are
  // the hook's, and the transcript must not put them in the person's mouth.
  if (typeof origin.hookNudge === "number" && origin.hookNudge > 0) {
    const by = origin.hookAsker as { hook?: unknown; endOfWork?: unknown } | null | undefined;
    blocks.push({
      kind: "hook-nudge", attempt: Math.floor(origin.hookNudge),
      ...(typeof by?.hook === "string" && by.hook ? { hook: by.hook.slice(0, 80) } : {}),
      ...(by?.endOfWork === true ? { endOfWork: true as const } : {}),
    });
  }
  if (typeof origin.toolBudgetResume === "number" && origin.toolBudgetResume > 0) {
    blocks.push({ kind: "tool-budget-resume" });
  }
  if (origin.dispatched === true) {
    // Ids only on a row that IS an envelope, and only when there are any: a
    // list of comments on a row nobody dispatched would be an anchor pointing
    // at words this turn never carried, and an empty list would claim the
    // resume delivered nothing when a kickoff simply has nothing to deliver.
    const ids = Array.isArray(origin.commentIds)
      ? origin.commentIds.filter((id): id is string => typeof id === "string" && id.length > 0)
      : [];
    // A channel's relay dispatches the words of whoever wrote there, and a session may say
    // `dispatched` too: who wrote the row is on it all the same.
    const from = origin.route ? { route: origin.route } : {};
    const who = origin.byPerson === true ? { byPerson: true as const } : {};
    blocks.push({ kind: "dispatched-envelope", ...(ids.length ? { commentIds: ids } : {}), ...who, ...from });
  } else if (origin.cardOutcome === true) {
    // A card's outcome or a mail wait: the row IS the wake (SUBAGENT-33), so a
    // nudge or a budget resume after it continues an unattended turn.
    blocks.push({ kind: "dispatched-envelope", wake: true, ...(origin.cards?.length ? { cards: origin.cards } : {}) });
  }
  type Exit = { processId?: unknown; exitCode?: unknown; label?: unknown; also?: unknown } | null | undefined;
  const first = origin.processExit as Exit;
  // A wake of several commands names the others in `also`: one block each.
  for (const exit of [first, ...(Array.isArray(first?.also) ? (first.also as Exit[]) : [])]) {
    if (!exit || typeof exit !== "object" || typeof exit.processId !== "string" || !exit.processId) continue;
    blocks.push({
      kind: "process-exit",
      processId: exit.processId,
      exitCode: typeof exit.exitCode === "number" ? exit.exitCode : null,
      label: typeof exit.label === "string" ? exit.label : "",
      // Written from the wake's own fields: this row IS the wake (SUBAGENT-33).
      wake: true,
    });
  }
  const job = origin.scheduledJob as { jobId?: unknown; runId?: unknown } | null | undefined;
  if (job && typeof job === "object" && typeof job.jobId === "string" && job.jobId && typeof job.runId === "string" && job.runId) {
    blocks.push({ kind: "scheduled-job", jobId: job.jobId, runId: job.runId, ...(origin.route ? { route: origin.route } : {}) });
  }
  const cards = subagentCards(origin.subagentResults);
  if (cards.length) blocks.push(origin.subagentResultsShown === true ? { kind: "subagent-result", results: cards, shown: true, wake: true } : { kind: "subagent-result", results: cards, wake: true });
  // Another session's words, or a channel's, with their sender: before the copied marks,
  // because the same text sent again is a new message, by whoever sends it now.
  if (!blocks.length && origin.route) blocks.push({ kind: "agent-message", route: origin.route });
  // A row that says who wrote it keeps its own word: a real dispatch carries
  // its own ids. Only a bare resend takes the marks of the row it repeats.
  if (!blocks.length && origin.repeats) {
    for (const mark of origin.repeats) {
      // No comment ids: the row it repeats already delivered them, and a second
      // anchor would draw the same words twice on the card. No `wake` either:
      // the copy (a person's Retry, a resend, a steered row) is drawn as the
      // machine's words but opened by whoever sent it, so it never makes its
      // turn unattended (SUBAGENT-33).
      // A person's Retry of a nudge is the person's turn, not a continuation:
      // `byPerson` keeps `answersWakeRow` from walking past it (SUBAGENT-34).
      if ((mark.kind === "goal-nudge" || mark.kind === "hook-nudge" || mark.kind === "tool-budget-resume") && origin.resumed !== true) {
        blocks.push({ ...mark, byPerson: true });
        continue;
      }
      blocks.push(mark.kind === "dispatched-envelope" ? { kind: "dispatched-envelope", ...(mark.byPerson ? { byPerson: true as const } : {}) } : withoutWake(mark));
    }
  }
  return blocks.length ? blocks : undefined;
}

/**
 * The machine's marks (`MACHINE_ROW_KINDS`) on the chat's last user row, when
 * `content` repeats that row word for word; undefined otherwise. Equality with
 * one marked row, never a guess from the text: recognising an envelope by its
 * words is the migration's alone.
 */
/** The marks a bare resend copies: the machine's rows, an agent's message with its sender, and the budget resume that continues a turn. */
const COPIED_KINDS: readonly unknown[] = [...MACHINE_ROW_KINDS, "agent-message", "tool-budget-resume"];

export function repeatedRowMarks(
  db: { query(sql: string): { get(...args: string[]): unknown; all?(...args: string[]): unknown[] } },
  sessionKey: string,
  content: string,
): ContentBlock[] | undefined {
  try {
    const row = db.query(
      `SELECT content = ?2 AS same, blocks, sort_order AS ord FROM messages WHERE session_key = ?1 AND role = 'user' AND ${NOT_STEERED_ROW}
        ORDER BY sort_order DESC, rowid DESC LIMIT 1`,
    ).get(sessionKey, content) as { same: number | null; blocks: unknown; ord: number } | null;
    if (row?.same !== 1) return undefined;
    const blocks = JSON.parse(decodeCol(row.blocks) ?? "null") as ContentBlock[] | null;
    let marks = Array.isArray(blocks) ? blocks.filter((b) => COPIED_KINDS.includes(b?.kind)) : [];
    // A HOOK'S WORDS TRAVEL ONLY TO A RESEND OF A ROW NOBODY ANSWERED: the
    // Retry of a hook turn that failed, the boot resuming one that was cut.
    // After an answer, the same words («continua») are the person typing
    // them (review of PR 1623, defects 3 and A).
    if (marks.some((b) => b.kind === "hook-nudge") && answeredAfter(db, sessionKey, row.ord)) {
      marks = marks.filter((b) => b.kind !== "hook-nudge");
    }
    return marks.length ? marks : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Has the model answered after the row at `ord`? Words count as an answer,
 * also when the output cap cut them: that notice is an `error` block WITHOUT a
 * `cause` (a length limit, not a fault). A row whose only words are a notice,
 * or that carries an attributed error (a fault, a refusal), is no answer: its
 * Retry still resends the hook's row.
 */
function answeredAfter(
  db: { query(sql: string): { all?(...args: string[]): unknown[] } },
  sessionKey: string,
  ord: number,
): boolean {
  const rows = (db.query(
    `SELECT content, blocks FROM messages WHERE session_key = ?1 AND role = 'assistant' AND sort_order > ?2`,
  ).all?.(sessionKey, String(ord)) ?? []) as Array<{ content: string | null; blocks: unknown }>;
  const bare = (t: string) => t.replace(/^⚠️\s*/, "").trim();
  return rows.some((r) => {
    const words = bare(r.content ?? "");
    if (!words) return false;
    let blocks: Array<{ kind?: unknown; cause?: unknown; text?: unknown }> = [];
    try { const v = JSON.parse(decodeCol(r.blocks) ?? "null"); if (Array.isArray(v)) blocks = v; } catch { /* no blocks */ }
    if (blocks.some((b) => (MACHINE_ROW_KINDS as readonly unknown[]).includes(b?.kind))) return false;
    const errors = blocks.filter((b) => b?.kind === "error");
    if (errors.some((b) => b.cause !== undefined)) return false;
    // The notice alone, written as the row's text because nothing else was.
    return !errors.some((b) => typeof b.text === "string" && bare(b.text) === words);
  });
}

/**
 * A goal or hook nudge row, or the one resume after our tool budget
 * (`userRowMarks`): rows that continue the turn before them, told by their
 * mark and never by their words. A person's Retry of one (`byPerson`) is not:
 * it opens a turn of its own. Marks the encoder never compresses, so a `LIKE`
 * reads them. `t` is the table alias prefix ("" or "r.").
 */
const continuesRow = (t: string) => `(typeof(${t}blocks) = 'text' AND (${t}blocks LIKE '%"kind":"goal-nudge"%'
  OR ${t}blocks LIKE '%"kind":"hook-nudge"%' OR ${t}blocks LIKE '%"kind":"tool-budget-resume"%')
  AND ${t}blocks NOT LIKE '%"byPerson":true%')`;

/** The marks that say a row IS an automatic wake (never written on a copy). */
const WAKE_KINDS: readonly unknown[] = ["process-exit", "subagent-result", "dispatched-envelope"];

/**
 * Did the user row a resumed, re-adopted or continued turn answers come from
 * an automatic wake (a command's end, sub-agent results, a card's outcome, a
 * mail wait)? A boot resume and a re-adoption after a restart resend only the
 * words, never the wake's fields, so the row's own marks are what is left to
 * tell.
 *
 * The walk starts at the row a resume names (`resendOf`) when it exists,
 * otherwise at the chat's last user row that is neither steered nor a row that
 * continues (`continuesRow`). From there it follows the resend chain in
 * `resend_counts` (`last_copy_id` -> `message_id`, as in `resendChainOf`) back
 * to the row first written, so a turn resumed at boot and re-adopted after a
 * second restart is still the wake's. When that row only continues the turn
 * before it (a nudge, the budget resume, also when a boot resume names it), the
 * walk goes on to the last opening row before it, up to 8 steps: a nudge after
 * a wake's turn is as unattended as that turn, one after a person's turn keeps
 * its panel (SUBAGENT-34).
 *
 * The row found is a wake only when a block says `wake: true` (written from the
 * wake's fields, never on a copy: a person's Retry of a wake's words is the
 * person's turn) AND no person steered words in after it: someone is there now
 * (SUBAGENT-33). A steered row an agent wrote (`byAgent`) does not count, as it
 * does not live (`attendedBySteer`).
 */
export function answersWakeRow(
  db: { query(sql: string): { get(...args: Array<string | number | null>): unknown } },
  sessionKey: string,
  messageId?: string,
): boolean {
  try {
    const opener = (before: number | null) => (db.query(
      `SELECT id FROM messages WHERE session_key = ?1 AND role = 'user' AND ${NOT_STEERED_ROW} AND NOT ${continuesRow("")}
        AND (?2 IS NULL OR sort_order < ?2) ORDER BY sort_order DESC, rowid DESC LIMIT 1`,
    ).get(sessionKey, before) as { id: string } | null)?.id;
    const named = messageId
      ? (db.query(`SELECT id FROM messages WHERE id = ?2 AND session_key = ?1 AND role = 'user'`).get(sessionKey, messageId) as { id: string } | null)?.id
      : undefined;
    let id = named ?? opener(null);
    for (let step = 0; id && step < 8; step++) {
      const row = db.query(
        `SELECT r.blocks AS blocks, r.sort_order AS ord, ${continuesRow("r.")} AS continues,
          EXISTS (
            SELECT 1 FROM messages s WHERE s.session_key = ?1 AND s.sort_order > r.sort_order AND s.role = 'user'
              AND typeof(s.blocks) = 'text' AND s.blocks LIKE '%"kind":"steered"%' AND s.blocks NOT LIKE '%"byAgent":true%'
          ) AS attended
          FROM messages r WHERE r.session_key = ?1 AND r.id = (
            WITH RECURSIVE up(id, hop) AS (
              SELECT ?2, 0
              UNION ALL
              SELECT c.message_id, up.hop + 1 FROM resend_counts c JOIN up ON c.last_copy_id = up.id
                WHERE c.session_key = ?1 AND up.hop < 8
            ) SELECT id FROM up ORDER BY hop DESC LIMIT 1
          )`,
      ).get(sessionKey, id) as { blocks: unknown; ord: number; continues: number; attended: number } | null;
      if (!row) return false;
      if (row.continues) { id = opener(row.ord); continue; }
      if (row.attended) return false;
      const blocks = JSON.parse(decodeCol(row.blocks) ?? "null") as Array<{ kind?: unknown; wake?: unknown }> | null;
      return Array.isArray(blocks) && blocks.some((b) => WAKE_KINDS.includes(b?.kind) && b.wake === true);
    }
    return false;
  } catch {
    return false;
  }
}

/** The processes whose wake opened this turn, comma separated, as `commandWakeState` takes them. */
export function ownWakeIds(processExit: unknown): string | undefined {
  const exit = processExit as { processId?: unknown; also?: Array<{ processId?: unknown }> } | null | undefined;
  if (!exit?.processId) return undefined;
  return [exit.processId, ...(exit.also ?? []).map((o) => o.processId)].join(",");
}
