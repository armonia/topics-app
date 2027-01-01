/**
 * Archive ref for the commits of a task that was closed without a land.
 *
 * The worktree GC used to land such a branch into main before reaping it. A
 * card closed on purpose WITHOUT a land (decided in review) is not a debt: its
 * commits must never reach main. The only thing the GC may do for them is keep
 * them reachable under a ref nobody merges from, then free the checkout.
 */

export const ARCHIVE_REF_PREFIX = "refs/topics/archive/";

