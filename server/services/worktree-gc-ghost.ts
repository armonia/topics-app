/**
 * The verdict on a ghost worktree row (its branch is gone). Pure.
 */
import type { TaskStatus } from "./worktree-gc";

/**
 * What to do with the TASK when its worktree row is a ghost (branch gone):
 *  - `none`: no live task to touch, the row is dead weight and nothing more;
 *  - `park`: a task that claimed to be working there lost its branch: it is
 *    parked, because its session no longer exists;
 *  - `unbind`: the link with the dead worktree is dropped and THE STATUS IS NOT
 *    TOUCHED. The task failed at nothing.
 */
export type GhostRowTaskAction = "none" | "park" | "unbind";

export interface GhostRowInput {
  /** Status of the task bound to the worktree, `null` if orphaned. */
  taskStatus: TaskStatus | null;
  taskArchived: boolean;
  /**
   * The task's delivery commit is on main, by CONTENT (`classifyLanding`):
   * `true` landed, `false` provably not, `null` cannot tell (no delivery
   * recorded, repo unreadable). `null` is not a synonym of `false`, the same
   * rule as `AbandonBranchState.unverified`.
   */
  deliveryLanded: boolean | null;
}

/**
 * A GHOST ROW HAS TWO OPPOSITE CAUSES, and for a year only one was seen.
 *
 * A `branch` mode worktree whose branch no longer exists could mean "the branch
 * was lost" or "the branch was PRUNED because the work landed". The GC always
 * read the first, parked the task as `failed` and dropped it into backlog. On
 * 12/08 that happened to four cards out of four within one hour, all in
 * `review`, all just landed: the land prunes the branch, the sweep finds the
 * ghost row, and the human decision vanishes from the column where the human
 * looks for it. It hit the cards that CLOSED WELL.
 *
 * Two rules, in this order, neither new to the project:
 *  1. if the delivery is on main, the branch was pruned after a successful
 *     landing: the normal end of the story (the same content reading as
 *     `landing-audit`, which also holds for a squashed land);
 *  2. a card in `review` is not waiting for an agent, it is waiting for a
 *     PERSON: the dispatcher has nothing to say about it, not even when it
 *     really does not know where the branch went. The link is dropped, the
 *     thread says so, and the card stays where the human is looking at it.
 * Everything else, a task that claims to be working in there, is parked as
 * before: there the session really is gone.
 */
export function decideGhostRow(input: GhostRowInput): { task: GhostRowTaskAction; reason: string } {
  const terminal = input.taskStatus === null || input.taskStatus === "done" || input.taskArchived;
  if (terminal) return { task: "none", reason: "branch già sparito (riga fantasma)" };
  if (input.deliveryLanded === true) {
    return { task: "unbind", reason: "il ramo è stato potato dopo un atterraggio riuscito" };
  }
  if (input.taskStatus === "review") {
    return { task: "unbind", reason: "il branch del worktree non esiste più" };
  }
  return { task: "park", reason: "il branch del worktree non esiste più" };
}
