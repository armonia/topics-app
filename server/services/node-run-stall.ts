/**
 * A node run that answers every poll but never moves.
 *
 * The dead-poll rule (`NODE_DEAD_POLLS`) only buries a run whose node stops answering.
 * A node that keeps answering with the same report forever was never caught: on
 * 14/12/2026 five cards sat `in_progress` with their run open for days (four on the
 * Claude cloud since 11/12, one mirrored onto a Linux node that never starts a card
 * requiring macOS, reported `todo` at every poll). The heartbeat here is the report
 * itself: any change in status, chip, comments, delivery or usage counts as a beat,
 * and the newest comment the node wrote counts too. A long build prints nothing and
 * moves none of that, so the node's `aliveAt` (a process alive in the run's worktree,
 * or its newest change, see `node-run-liveness.ts`) is a beat as well. Past `NODE_STALL_MS` without one,
 * the run is closed and the card goes back to the queue, off that node.
 */
import type { NodeRunReport } from "./node-client";

/** Longer than any honest silence of a working run (a long turn still moves usage or writes comments). */
export const NODE_STALL_MS = 3 * 60 * 60_000;

/**
 * How long this process watches a report before trusting the persisted clocks alone. A restart
 * forgets the in-memory watch: without this window a working run whose comments are old would be
 * buried at the first poll after every restart, before it had a chance to move.
 */
export const NODE_STALL_OBSERVE_MS = 20 * 60_000;

/**
 * How long the node's `aliveAt` alone may keep a run open. A process parked in the worktree
 * (a hung agent, a dev server left running) reads as alive forever: past this much silence in
 * the report itself, the run is closed anyway.
 */
export const NODE_ALIVE_ONLY_MAX_MS = 12 * 60 * 60_000;

export interface StallWatch {
  fingerprint: string;
  /** When this process first saw the current fingerprint. */
  since: number;
  /** True once the fingerprint changed under this process: `since` is then a real beat. */
  moved: boolean;
}

/** What a beat is: everything in the report that a run doing work would move. */
export function reportFingerprint(report: NodeRunReport): string {
  const usage = report.usage ? `${report.usage.tokens}/${report.usage.costCents}` : "";
  const lastComment = report.comments.length ? report.comments[report.comments.length - 1]!.id : "";
  return [report.status, report.dispatchState ?? "", report.comments.length, lastComment, report.deliveryCommit ?? "", usage].join("|");
}

function newestCommentAt(report: NodeRunReport): number {
  let newest = 0;
  for (const c of report.comments) {
    const t = Date.parse(c.createdAt);
    if (Number.isFinite(t) && t > newest) newest = t;
  }
  return newest;
}

/**
 * Updates the watch with this poll and says whether the run is stalled. The last beat survives a
 * restart through what is persisted (the card's launch time, the node's newest comment), so a run
 * dead for days is caught after one observation window instead of never; a change seen live
 * counts as a beat of its own. A run in review is never stalled here: its delivery has its own path.
 */
export function observeRun(
  watch: StallWatch | undefined,
  report: NodeRunReport,
  input: { now: number; launchedAt: number | null },
  stallMs = NODE_STALL_MS,
): { watch: StallWatch; stalled: boolean } {
  const { now } = input;
  const fingerprint = reportFingerprint(report);
  const next: StallWatch = !watch
    ? { fingerprint, since: now, moved: false }
    : watch.fingerprint !== fingerprint ? { fingerprint, since: now, moved: true } : watch;
  const reportBeat = next.moved ? next.since : Math.max(input.launchedAt ?? now, newestCommentAt(report));
  // The node's own sign of life (a process in the worktree, or its newest change): a silent build is not a stall.
  const lastBeat = now - reportBeat >= NODE_ALIVE_ONLY_MAX_MS ? reportBeat : Math.max(reportBeat, report.aliveAt ?? 0);
  const stalled = report.status !== "review" && now - next.since >= NODE_STALL_OBSERVE_MS && now - lastBeat >= stallMs;
  return { watch: next, stalled };
}
