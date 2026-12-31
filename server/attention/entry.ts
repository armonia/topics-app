/**
 * One subject as the attention store (`store.ts`) holds it: the saved row, the
 * re-read inputs, and what is derived from a row alone. Nothing here reads or
 * writes the table: the store is its only writer.
 */
import type { AttentionOutcome, AttentionReason, AttentionState, AttentionTaskMap } from "../../shared/attention";
import type { AttentionCard, AttentionHold, AttentionLastTurn } from "./compose";
import type { SubjectDescription } from "./deps";

/** The saved part of a subject: one row of `subject_attention`. */
export interface SavedRow {
  subject: string;
  state: AttentionState;
  reason: AttentionReason | null;
  outcome: AttentionOutcome | null;
  detail: string | null;
  since: string;
  epoch: number;
  epochCause: string | null;
  seenEpoch: number;
  lastTurn: AttentionLastTurn | null;
  seenAt: string | null;
  background: AttentionTaskMap;
  /** When the current epoch's question was first announced; null when it is no live question. */
  askedAt: string | null;
  updatedAt: string;
}

/** The re-read part: gone at a restart, read again from where it lives. */
export interface LiveInputs {
  archived?: boolean;
  deleted?: boolean;
  closed?: boolean;
  dispatched?: boolean;
  holds: Record<string, AttentionHold>;
  /** The card's state, and the words of its announce, which the task service knows. */
  card?: (AttentionCard & { words?: SubjectDescription; projectId?: string | null; title?: string | null }) | null;
  turnOpen?: boolean;
  backgroundGrace?: boolean;
}

export interface Entry {
  row: SavedRow;
  live: LiveInputs;
  graceTimer: ReturnType<typeof setTimeout> | null;
  /** What the last frame said, so an unchanged recomposition stays silent. */
  sentKey: string | null;
  /** The row as the table holds it (`rowKey`), so an unchanged one is not written again; null = write it. */
  savedKey?: string | null;
  /**
   * Read from the table after a restart: the wait that was open when the
   * server stopped, by kind. The bridge of a child that outlived the restart
   * says it again with an id of the new process; it is the same wait.
   */
  carriedHolds?: Partial<Record<AttentionHold["kind"], string>>;
  /** The words of the wait carried across the restart: what tells it from a different question asked after it. */
  carriedText?: string | null;
  /** Causes that are the current epoch's too: the wait open at the restart, and what its end left. */
  sameEpochCauses?: Set<string>;
  /**
   * The last turn closed live under this process, or a task in flight across the restart
   * (`restored`) that held the turn left live, its end read or a cron fired by a prompt: the end
   * of that work is a live fact, even when a reattach's catch-up is what removes the task that
   * held it last.
   * Memory only: what the table holds at a start closed before it. The start's recomposition keeps it, as it
   * keeps the rest this process said: it runs after the surviving turns are adopted,
   * with hooks already arriving.
   */
  lastTurnLive?: boolean;
  /**
   * The person opened this sub-agent (its seen door): from then on it is a chat
   * like any other. Memory only: after a restart it is quiet again until reopened.
   */
  engaged?: boolean;
  /**
   * The last `FINISHED_KEEP` ids of tasks whose end was read (`finishBackgroundTasks`), and whether a late read
   * read it, even once: then it ended before the restart. Memory only, kept through the start's reread: a hook
   * still on its way must not put the task back. Over the cap the late ones leave first.
   */
  finishedTasks?: Map<string, boolean>;
  /**
   * The ids of the tasks the row held when this process loaded it: the ones in flight across the
   * restart, whichever turn launched them. A late read marks its turn only once none is left
   * (`finishBackgroundTasks`). Memory only, kept through the start's reread, which would also see
   * the tasks this process watched being launched.
   */
  restored?: Set<string>;
}

/**
 * The wait a saved row was lit by when the server stopped: its cause is
 * `hold:<kind>:<id>` and its state still says it. A wait already answered
 * (the row moved on) carries nothing, so a new question is a new epoch.
 */
export function carriedOf(row: SavedRow): Pick<Entry, "carriedHolds" | "carriedText" | "sameEpochCauses"> {
  const cause = row.epochCause;
  if (!cause || row.state !== "needs-you" || !row.reason || !cause.startsWith(`hold:${row.reason}:`)) return {};
  const id = cause.slice(`hold:${row.reason}:`.length);
  if (!id) return {};
  return { carriedHolds: { [row.reason as AttentionHold["kind"]]: id }, carriedText: row.detail, sameEpochCauses: new Set([cause]) };
}

/** What a row says, without the time it was written. */
export function rowKey(r: SavedRow): string {
  return JSON.stringify([r.state, r.reason, r.outcome, r.detail, r.since, r.epoch, r.epochCause, r.seenEpoch, r.lastTurn, r.seenAt, r.background, r.askedAt]);
}
