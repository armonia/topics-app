/**
 * Generated artifacts that agent tooling drops into a worktree: never part of
 * the deliverable, never a reason to refuse a review or keep a worktree alive.
 *
 * One list for two readers: the review gate (`task-automerge.ts`) and the guard
 * before an automatic removal (`branch-custody.ts`). If they diverged, a folder
 * the review calls clean would stay forever because the guard sees it dirty
 * (PR 2260 verification).
 */
export const WORKTREE_JUNK = [/^\.topics-daemon\//, /^graphify-out\//, /^\.claude-task-summary\.md$/];

/** True when the path (relative to the worktree root) is tooling junk. */
export function isWorktreeJunk(path: string): boolean {
  return WORKTREE_JUNK.some((rx) => rx.test(path));
}

/**
 * Paths of `git status --porcelain` (v1, no `-z`) that are real work.
 *
 * A rename or copy line (`R  old -> new`) carries two paths: it counts as junk
 * only when BOTH are junk. `R  graphify-out/a -> src/real.ts` is uncommitted
 * work in `src/real.ts`, and reading only one side would let an automatic
 * cleanup throw it away. A path that itself contains " -> " splits wrongly, but
 * the error can only add non-junk paths, so doubt falls on the side of keeping.
 */
export function realDirtPaths(porcelain: string): string[] {
  const out: string[] = [];
  for (const line of porcelain.split("\n")) {
    if (!line) continue;
    const xy = line.slice(0, 2);
    const rest = line.slice(3);
    const paths = /[RC]/.test(xy) ? rest.split(" -> ") : [rest];
    for (const raw of paths) {
      const p = raw.replace(/^"|"$/g, "");
      if (!isWorktreeJunk(p)) out.push(p);
    }
  }
  return out;
}
