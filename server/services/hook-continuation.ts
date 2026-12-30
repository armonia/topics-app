/**
 * THE TURN A `turn-end` HOOK ASKS FOR (HOOKS-04), Claude Code's Stop hook on
 * the native runtime.
 *
 * A `turn-end` command that exits 0 and prints `{"decision":"block","reason":
 * "<text>"}` (`lifecycle-hooks.ts` parses it) gets `<text>` sent to the same
 * chat as the next turn, so the agent carries on with its whole context and
 * its tools. The use that asked for it: an agent whose report says the session
 * can be closed is asked by a hook to run its own retrospective and apply it.
 *
 * ── Through the chat route, like the goal loop ───────────────────────────────
 * The text goes out through `ChatGoalLoop.resend`, the same door the goal loop
 * uses, for the same reason (`goal-continuation.ts` header): a second way of
 * talking to the provider would skip the route's guarantees, the 409 on a turn
 * already in flight first. The row is a `user` one marked `hook-nudge`, so the
 * transcript draws one service line and never the person saying it.
 *
 * ── The brakes ───────────────────────────────────────────────────────────────
 * THE COUNTER IS THE DATABASE: the `hook-nudge` rows of the current round
 * (`hookChainLength`). A round opens with the last row the person typed or the
 * last event from outside the chat (another chat's message, a wake, a
 * sub-agent's result): without the second, `stop_hook_active` stayed true for
 * hours in chats driven by events, with the guards that read it switched off.
 * Not the request body: a machine turn in between (the goal loop, the
 * tool-budget or boot resume) carries no hook attempt, and a counter read from
 * the body restarted at zero on each of them and looped forever (review of PR
 * 1623). Those turns continue the round, and the count survives a restart. Past
 * `HOOK_CONTINUATION_LIMIT` the request is not sent and stays owed; a chain
 * already started is what the hook reads as `stop_hook_active`.
 *
 * A round alone is no ceiling: the continued turn may start a command or a
 * sub-agent whose result opens the next round, with nobody watching. So past
 * `HOOK_CONTINUATION_TOTAL_LIMIT` continuations since the person's last row,
 * outside events open no round any more; only the person does.
 *
 * Not continued either, each with a line in the log:
 * - a turn that did not end on its own (stopped, failed, discarded) or left a
 *   question waiting on the person: Claude Code does not run Stop on an
 *   interrupt either;
 * - a turn that is no longer the chat's last word when the hook answers (it
 *   may take 60 s): something newer happened, and the verdict is stale;
 * - a native sub-agent's chat: a nudge would set a retired child running
 *   again, and its parent drives it (`send_to_agent`);
 * - a turn end for which the goal loop really bought a turn (continuation or
 *   tool-budget resume): ONE turn per turn end, and the goal loop decides
 *   first; the hook's request waits for its outcome (`goalBoughtTurn`). A goal
 *   achieved, capped or stalled leaves the end to the hook.
 *
 * Known and accepted (fails on the safe side): after a restart that cut a
 * turn, the resume's copy of an interrupted person message may leave the
 * ceiling closed until the person writes again.
 *
 * ── Owed, not lost ───────────────────────────────────────────────────────────
 * A request refused for a passing reason (the chat moved on, the goal loop's
 * turn, the route's 409, a ceiling) is owed to the chat and goes at a later
 * turn end, under the same brakes: a hook often asks only once. One entry per
 * hook: only the hook itself, or a request saying the same words, replaces it.
 *
 * ── Never fatal ──────────────────────────────────────────────────────────────
 * The turn that ended is over and written. Whatever goes wrong here (the route
 * refusing with a 409 because another turn took the session, a thrown error)
 * is a line in the log and nothing else.
 */

import type { ContinuationMark } from "./goal-continuation";
import { markedAsker, type HookAsker, type HookRequest } from "./lifecycle-hooks";
import { decodeCol } from "../../shared/message-blob";
import { hasMachineMark } from "../../shared/prompt-number";

/** Consecutive hook continuations a session may chain before the request is ignored. */
export const HOOK_CONTINUATION_LIMIT = 3;

/** The slice of `Database` read here. */
interface QueryDb {
  query(sql: string): { get(...args: string[]): unknown; all(...args: string[]): unknown[] };
}

/** Hook continuations a session may run since the person's last row, whatever rounds opened in between. */
export const HOOK_CONTINUATION_TOTAL_LIMIT = 10;

/** Rows read at a time when looking back. */
const CHAIN_SCAN_ROWS = 50;

type Marks = Array<{ kind?: unknown; wake?: unknown; route?: unknown; byPerson?: unknown; byAgent?: unknown }>;

/**
 * The `hook-nudge` rows of the session's current round: those written since the
 * last row the person typed or the last event from outside. Continuations in
 * between (goal nudges, resumes, the board's own envelopes) neither count nor
 * reset it. Once the rows since the PERSON's last one reach
 * `HOOK_CONTINUATION_TOTAL_LIMIT`, that total is the answer: at a ceiling,
 * whatever arrived from outside.
 */
export function hookChainLength(db: QueryDb, sessionKey: string): number {
  const parse = (raw: unknown): Marks | null => {
    try { const v = JSON.parse(decodeCol(raw as never) ?? "null"); return Array.isArray(v) ? v : null; } catch { return null; }
  };
  try {
    const page = db.query(
      `SELECT id, blocks FROM messages WHERE session_key = ? AND role = 'user' ORDER BY sort_order DESC, rowid DESC LIMIT ${CHAIN_SCAN_ROWS} OFFSET CAST(? AS INTEGER)`,
    );
    let round = 0;
    let total = 0;
    let roundOpen = true;
    // Page by page, never a fixed window: events between two continuations must
    // not push the older ones out of the total.
    for (let offset = 0; ; offset += CHAIN_SCAN_ROWS) {
      const rows = page.all(sessionKey, String(offset)) as Array<{ id: string; blocks: unknown }>;
      for (const r of rows) {
        const blocks = parse(r.blocks);
        if (blocks?.some((b) => b?.kind === "hook-nudge")) {
          if (roundOpen) round++;
          if (++total >= HOOK_CONTINUATION_TOTAL_LIMIT) return total;
          continue;
        }
        // `wake` is written from the wake's own fields and stripped from every
        // resent copy, so it is a new event even if its turn was resumed later.
        if (blocks?.some((b) => b?.wake === true)) { roundOpen = false; continue; }
        // Outside events whose copies can keep the mark: a resume is told below.
        if (hasMachineMark(blocks) && !blocks?.some(isOutsideEvent)) continue;
        // A resume's row (the tool-budget resume of the goal loop, the boot's
        // resend) carries no mark of its own: its answer carries `ripreso`
        // (`chat-stream-setup.ts`). It is the machine's doing, not the person's.
        if (resumedRow(db, r.id, parse)) continue;
        if (isPersonRow(blocks)) return round; // the person's words: both counts start here
        roundOpen = false; // an outside event: a new round, the same total
      }
      if (rows.length < CHAIN_SCAN_ROWS) return round;
    }
  } catch {
    // Unreadable: count as at the ceiling. A brake that fails open is no brake.
    return HOOK_CONTINUATION_LIMIT;
  }
}

/** A row that opens a round: did the person write it, or did it come from elsewhere? */
function isPersonRow(blocks: Marks | null): boolean {
  if (blocks?.some((b) => b?.kind === "dispatched-envelope" && b.byPerson === true)) return true;
  if (hasMachineMark(blocks)) return false;
  return !blocks?.some((b) => b?.kind === "agent-message" || b?.kind === "tool-budget-resume" || (b?.kind === "steered" && (b.byAgent === true || !!b.route)));
}

/** A machine row that brings something new from outside the chat: a scheduled job, or words relayed from elsewhere. */
function isOutsideEvent(b: Marks[number]): boolean {
  return b?.kind === "scheduled-job" || (b?.kind === "dispatched-envelope" && (!!b.route || b.byPerson === true));
}

function resumedRow(db: QueryDb, userRowId: string, parse: (raw: unknown) => Marks | null): boolean {
  const answers = db.query(`SELECT blocks FROM messages WHERE parent_id = ? AND role = 'assistant'`).all(userRowId) as Array<{ blocks: unknown }>;
  return answers.some((a) => parse(a.blocks)?.some((b) => b?.kind === "ripreso") ?? false);
}

/** The goal loop's outcomes (`createGoalContinuation`) that sent the chat a turn of its own. */
export function goalBoughtTurn(outcome: string): boolean {
  return outcome === "continued" || outcome === "tool-budget-resumed";
}

/**
 * The id of the session's newest row that is not a machine notice: a goal
 * loop's stop line written after the turn is not a newer turn.
 */
export function lastRowIdOf(db: QueryDb, sessionKey: string): string | null {
  try {
    const rows = db.query(`SELECT id, blocks FROM messages WHERE session_key = ? ORDER BY sort_order DESC, rowid DESC LIMIT ${CHAIN_SCAN_ROWS}`).all(sessionKey) as Array<{ id: string; blocks: unknown }>;
    for (const r of rows) {
      let blocks: unknown = null;
      try { blocks = JSON.parse(decodeCol(r.blocks as never) ?? "null"); } catch { blocks = null; }
      if (!hasMachineMark(Array.isArray(blocks) ? blocks : null)) return r.id;
    }
    return null;
  } catch {
    return null;
  }
}

interface HookContinuationInput {
  sessionKey: string;
  /** The chat is a native sub-agent's (`turn.nativeChildChat`, read by the route from `subagents`). */
  subagentChat: boolean;
  /** What the hook printed as `reason`. */
  text: string;
  /** Which hook, written on the row: only the one declared `endOfWork` closes a chat's work. */
  askedBy?: HookAsker;
  /** `text` hook by hook, when it is made of more than one request. */
  requests?: HookRequest[];
  /** `hookChainLength` when the turn ended (the turn's own row included). */
  chainLength: number;
  /** `lastRowIdOf` when the turn ended: the continuation goes only if it is still the last word. */
  turnLastRowId: string | null;
  /** The model closed the turn by itself (`end_turn`) and nothing was discarded. */
  endedCleanly: boolean;
  /** A question of the chat still waits on its person. */
  pendingAsk: boolean;
  /** The goal loop bought a turn for this same turn end (`goalBoughtTurn`). */
  goalOwnsTurn: boolean;
}

interface HookContinuationDeps {
  db: QueryDb;
  resend: (input: { sessionKey: string; text: string; attempt: number; mark?: ContinuationMark; askedBy?: HookAsker }) => Promise<void>;
  log?: (msg: string) => void;
}

type HookContinuationResult = "sent" | "capped" | "not-clean" | "waiting-human" | "stale" | "subagent" | "goal-owns" | "failed" | "nothing";

/** Said before a request that arrives late, so the agent does not read it as about its last turn. */
export const CARRIED_NUDGE_PREFIX = "Asked at the end of an earlier turn of this chat and not sent then (skip what no longer applies):\n";

// Per database and in memory: a restart forgets what was owed. One entry per request.
const owedByDb = new WeakMap<QueryDb, Map<string, HookRequest[]>>();

function owedOf(db: QueryDb): Map<string, HookRequest[]> {
  let owed = owedByDb.get(db);
  if (!owed) owedByDb.set(db, (owed = new Map()));
  return owed;
}

const textOf = (requests: HookRequest[]) => requests.map((r) => r.text).join("\n\n");

/** What the chat is owed once the new requests (possibly none) join it. */
function joined(earlier: HookRequest[], now: HookRequest[], log: (why: string) => void): HookRequest[] {
  const added = [...now];
  const kept = earlier.filter((old) => {
    const hook = old.askedBy?.hook;
    if (hook && added.some((r) => r.askedBy?.hook === hook)) {
      log(`the earlier request is not needed: ${hook} asked again`);
      return false;
    }
    const at = added.findIndex((r) => r.text.includes(old.text));
    if (at < 0) return true;
    log("the earlier request is not needed: the new one says it");
    added[at] = { text: added[at]!.text, askedBy: added[at]!.askedBy ?? old.askedBy };
    return false;
  });
  return [...kept, ...added];
}

/** Send the continuation a `turn-end` hook asked for, under the brakes above. Never throws. */
export async function continueAfterTurnEndHook(
  input: HookContinuationInput,
  deps: HookContinuationDeps,
): Promise<HookContinuationResult> {
  const log = deps.log ?? ((m: string) => console.warn(m));
  const owed = owedOf(deps.db);
  const asked: HookRequest[] = input.requests ?? (input.text ? [{ text: input.text, askedBy: input.askedBy }] : []);
  // Every clean turn end comes here: with no request and nothing owed there is nothing to say.
  if (!input.text && !owed.get(input.sessionKey)) return "nothing";
  const tag = `[lifecycle-hooks] ${input.sessionKey}: ${input.text ? "turn-end hook asked to continue" : "an earlier turn-end request is owed"}`;
  const all = () => joined(owed.get(input.sessionKey) ?? [], asked, (why) => log(`${tag}: ${why}`));
  const keep = <R extends HookContinuationResult>(why: string, result: R, nudge = all()): R => {
    owed.set(input.sessionKey, nudge);
    log(`${tag}${why}, kept for the next turn end`);
    return result;
  };
  try {
    if (!input.endedCleanly) { log(`${tag}, but the turn did not end on its own: not sent`); return "not-clean"; }
    if (input.pendingAsk) { log(`${tag}, but a question waits on the person: not sent`); return "waiting-human"; }
    if (input.subagentChat) { log(`${tag}, but this is a sub-agent's chat (its parent drives it): not sent`); return "subagent"; }
    if (input.goalOwnsTurn) return keep(", but the goal loop already bought a turn for this turn end: not sent", "goal-owns");
    if (input.chainLength >= HOOK_CONTINUATION_TOTAL_LIMIT) {
      return keep(`, but ${input.chainLength} ran since the person last wrote: total ceiling of ${HOOK_CONTINUATION_TOTAL_LIMIT} reached`, "capped");
    }
    if (input.chainLength >= HOOK_CONTINUATION_LIMIT) {
      return keep(` again after ${input.chainLength} in a row: ceiling of ${HOOK_CONTINUATION_LIMIT} reached`, "capped");
    }
    // The hook may have taken up to its ceiling: a newer turn means a stale verdict.
    const now = lastRowIdOf(deps.db, input.sessionKey);
    if (!input.turnLastRowId || now !== input.turnLastRowId) return keep(", but the chat moved on since that turn ended: not sent", "stale");
    const before = owed.get(input.sessionKey);
    const nudge = all();
    const askedBy = markedAsker(nudge);
    // Late when something of an earlier turn is still in it.
    const text = before && textOf(nudge) !== textOf(asked) ? `${CARRIED_NUDGE_PREFIX}${textOf(nudge)}` : textOf(nudge);
    // Out before the send: the turn it opens ends inside `resend` and comes back here.
    owed.delete(input.sessionKey);
    try {
      await deps.resend({ sessionKey: input.sessionKey, text, attempt: input.chainLength + 1, mark: "hook-nudge", ...(askedBy ? { askedBy } : {}) });
    } catch (err) {
      // A 409 (another turn took the session) lands here: not sent, said so.
      return keep(`: not sent (${err instanceof Error ? err.message : String(err)})`, "failed", nudge);
    }
    return "sent";
  } catch (err) {
    log(`${tag}: not sent (${err instanceof Error ? err.message : String(err)})`);
    return "failed";
  }
}
