/**
 * The board contract: ONE declaration, read from both ends of the wire.
 *
 * Until 29/07 these types existed twice (`server/services/tasks.ts` +
 * `server/services/review-checks.ts` + `server/services/dispatch-capacity.ts`
 * on one side, `client/src/lib/board.ts` on the other) and the client copy was
 * already behind: `BoardSettings` did not know `dispatchRetryCap` nor
 * `dispatchRetryBackoffS`, fields the server WRITES in the `board_settings`
 * row and sends back on every GET. The client received them and threw them
 * away, and a PATCH built from its type would have silently zeroed them.
 *
 * The list of statuses was written three times too (the client-side type, its
 * `TASK_STATUSES`, and the server's private `const STATUSES`). Here it is ONE:
 * the type DERIVES from the value, so adding a kanban column without updating
 * the validation no longer compiles.
 *
 * `shared/` is the only folder both TS projects can include without breaking
 * the composite boundary (TS6307): see `shared/ws-outbound.ts`.
 */

export * from './board-base';
export * from './board-parking';
export * from './board-queue-reason';
export * from './board-contract';
export * from './board-questions';

/**
 * The cap "by resources" and its three pure functions live next door
 * (`dispatch-pressure.ts`) and come back out from here: every reader of the cap
 * already imports this file, and a second import path for the same subject is
 * how two halves of one contract start drifting.
 */
export * from './dispatch-pressure';
// The controller of that mode (budget, admission, freeze order) is a module of
// its own and comes out through the same door, for the same reason.
export * from './machine-budget';

/** What the delivery verdict needs from a card: the same fields on the client and on the server. */
export interface CodeToLandEvidence {
  assignedTopicId?: string | null;
  deliveryBranch?: string | null;
  deliveryCommit?: string | null;
  deliveryFilesChanged?: number | null;
  deliveryUncommittedFiles?: number | null;
  landingState?: string | null;
}

/**
 * Would closing this card as `done` park or lose its work? True for a branch that is not on main
 * (on the local main only counts as landed; `unpushed` is that case, as in `hasCodeToLand`). A branch verified empty (`deliveryFilesChanged === 0`)
 * has no code to lose. Enforced in the service for every actor; with the merge switch on, the PATCH
 * holds the card in review and lands it instead of reaching this refusal.
 */
export function doneBlockedByBranch(task: CodeToLandEvidence): boolean {
  if (!task.deliveryBranch) return false;
  if (task.landingState === "landed" || task.landingState === "superseded" || task.landingState === "unpushed") return false;
  // No session on the card: no land can be run for it (same reading as `hasCodeToLand`), so it never waits for one.
  if (task.assignedTopicId === null) return false;
  // Nothing measured and no commit of its own: a verified-empty branch has no code to lose.
  if (task.deliveryFilesChanged == null && !task.deliveryCommit) return false;
  return task.deliveryFilesChanged !== 0;
}

/**
 * Is there code on this card's branch that a land would still bring to main? One answer for the
 * client (does it draw the land button) and the server (does approve wait for the land), so an
 * approve never leaves a card in review with a button nobody sees.
 */
export function hasCodeToLand(task: CodeToLandEvidence): boolean {
  if (!task.assignedTopicId || !task.deliveryBranch) return false;
  if (task.landingState === "landed" || task.landingState === "superseded" || task.landingState === "unpushed") return false;
  // Outstanding edits block the merge; the card goes back to finish.
  if ((task.deliveryUncommittedFiles ?? 0) > 0) return false;
  if (task.deliveryFilesChanged != null) return task.deliveryFilesChanged > 0;
  return !!task.deliveryCommit;
}
