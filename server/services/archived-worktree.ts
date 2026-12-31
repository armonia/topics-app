import type { AppContext } from "../types";
import { existsSync } from "node:fs";
import { makeSerialQueue } from "../lib/serial-queue";
import { defaultRunGit } from "../../scripts/lib/git/own-commits";
import { listRepoWorktrees, pathKey, worktreeAdminDir } from "./worktree-owner";

type ArchiveContext = Pick<AppContext, "db" | "worktreeStore" | "worktreeManager">;

const removing = new Set<string>();
const restoreQueue = makeSerialQueue();

export const ARCHIVED_WORKTREE_ERROR_CODE = "archived_worktree_unavailable";

export function beginArchivedWorktreeRemoval(
  db: Pick<AppContext["db"], "prepare">, id: string, ref: string,
): (removed: boolean) => void {
  db.prepare("UPDATE worktrees SET archived_checkout_ref = ? WHERE id = ?").run(ref, id);
  removing.add(id);
  return (removed) => {
    try {
      if (!removed) db.prepare("UPDATE worktrees SET archived_checkout_ref = NULL WHERE id = ?").run(id);
    } finally {
      removing.delete(id);
    }
  };
}

/** Rehydrate the same row and checkout before any caller makes the chat active. */
export function restoreArchivedWorktree(ctx: ArchiveContext, id: string): Promise<void> {
  return restoreQueue.enqueue(id, async () => {
    const row = ctx.worktreeStore.get(id);
    if (!row?.archivedCheckoutRef) return;
    if (removing.has(id)) throw new Error("Worktree cleanup is in progress. Try reopening the chat again.");
    await ctx.worktreeManager.restoreArchivedCheckout(row, row.archivedCheckoutRef);
    ctx.db.prepare("UPDATE worktrees SET archived_checkout_ref = NULL WHERE id = ?").run(id);
  });
}

export async function restoreCheckout(
  repo: string, path: string, ref: string, add: (repo: string, path: string, args: string[]) => Promise<void>,
): Promise<void> {
  const branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null;
  // A crash before Git removed the checkout can leave the original checkout present.
  if (existsSync(path)) {
    const linked = (await listRepoWorktrees(defaultRunGit, repo))?.slice(1);
    const entry = linked?.find((candidate) => pathKey(candidate.path) === pathKey(path));
    if (!worktreeAdminDir(path) || !entry || entry.prunable
      || (branch ? entry.branch !== branch : !entry.detached || entry.head !== ref)) {
      throw new Error("The original worktree path is occupied.");
    }
    return;
  }
  if (branch && (await defaultRunGit(repo, ["show-ref", "--verify", ref])).code !== 0) {
    throw new Error("The original worktree branch is unavailable.");
  }
  await add(repo, path, branch ? ["--", path, branch] : ["--detach", "--", path, ref]);
}
