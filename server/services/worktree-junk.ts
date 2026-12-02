/**
 * Generated artifacts that agent tooling drops into a worktree: never part of
 * the deliverable, never a reason to refuse a review or keep a worktree alive.
 *
 * Una sola lista per due lettori: il cancello della review (`task-automerge.ts`)
 * e la guardia prima di una rimozione automatica (`branch-custody.ts`). Se
 * divergessero, una cartella che la review chiama pulita resterebbe per sempre
 * perché la guardia la vede sporca (verifica della PR 2260).
 */
export const WORKTREE_JUNK = [/^\.topics-daemon\//, /^graphify-out\//, /^\.claude-task-summary\.md$/];

/** `true` se il percorso (relativo alla radice del worktree) e' uno scarto degli strumenti. */
export function isWorktreeJunk(path: string): boolean {
  return WORKTREE_JUNK.some((rx) => rx.test(path));
}
