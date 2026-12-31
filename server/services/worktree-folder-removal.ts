/** The removal of a worktree's folder, apart from the row and the branch (`worktree-manager.ts`). */
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { NotificationRecordInput } from "../../shared/notification-log";
import { defaultRunGit, type GitRunner } from "../../scripts/lib/git/own-commits";
import { isWorktreeJunk } from "./worktree-junk";
import { removalMeansAlive } from "./worktree-platform";

export class WorktreeOperationError extends Error {
  constructor(
    message: string,
    public readonly stderr: string = "",
    public readonly code: number | null = null,
  ) {
    super(message);
    this.name = "WorktreeOperationError";
  }
}

/**
 * How many times, and how far apart, the delete retries removing a folder that
 * `git worktree remove` gave up on. The typical cause is a process still
 * writing in the tree during the removal: a second attempt half a second
 * later usually finds it gone.
 */
const RM_ATTEMPTS = 3;
const RM_RETRY_MS = 500;

export interface FolderRemovalDeps {
  /** Throws a WorktreeOperationError when git fails. */
  runGit: (cwd: string, args: string[]) => Promise<unknown>;
  notify?: (input: NotificationRecordInput) => void;
}

/**
 * Tool leftovers (`worktree-junk.ts`) out of a folder about to go, so that git can be asked to remove it WITHOUT
 * `--force`: forced, it would also take a file written a moment before. Only untracked paths git itself lists.
 */
export async function dropWorktreeJunk(absPath: string, git: GitRunner = defaultRunGit): Promise<void> {
  const r = await git(absPath, ["status", "--porcelain=v1", "--untracked-files=all", "-z"]);
  if (r.code !== 0) return;
  for (const entry of r.stdout.split("\0")) {
    const path = entry.startsWith("?? ") ? entry.slice(3) : "";
    if (path && isWorktreeJunk(path)) await rm(join(absPath, path), { force: true }).catch(() => undefined);
  }
}

/**
 * THE FOLDER GOES BEFORE THE ROW, or the row goes and the folder stays
 * forever.
 *
 * `git worktree remove --force` fails for ordinary reasons (a process still
 * writing in the tree, a registration git has already lost). The row is the
 * ONLY handle the GC has on a folder: once it is gone, a copy of the repo
 * weighing hundreds of MB is invisible to every sweep (`sage-well`, 137 MB).
 *
 * So: on failure we prune (idempotent) and remove the folder ourselves,
 * with a short retry. If it still stands after that, we throw: the row and the
 * branch stay, the error is logged and notified, the next sweep tries again.
 * Returning `false` here would read as "not found" to the route.
 */
export async function removeFolderOurselves(projectPath: string, absPath: string, cause: string, deps: FolderRemovalDeps): Promise<void> {
  try {
    await deps.runGit(projectPath, ["worktree", "prune"]);
  } catch (err) {
    const why = err instanceof WorktreeOperationError ? err.stderr || err.message : String(err);
    console.warn(`[WorktreeManager] git worktree prune failed for ${projectPath}:`, why);
  }
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= RM_ATTEMPTS; attempt++) {
    try {
      await rm(absPath, { recursive: true, force: true });
    } catch (err) {
      lastErr = err;
      // Windows: a process holds a file in there. Alive: no further attempts this pass.
      if (removalMeansAlive(err)) break;
    }
    if (!existsSync(absPath)) {
      console.log(`[WorktreeManager] folder removed by hand after git refused (attempt ${attempt}): ${absPath}`);
      return;
    }
    if (attempt < RM_ATTEMPTS) await new Promise((r) => setTimeout(r, RM_RETRY_MS));
  }
  const detail = lastErr instanceof Error ? lastErr.message : String(lastErr ?? "folder still present");
  console.error(`[WorktreeManager] cannot remove worktree folder ${absPath} (git: ${cause}; rm: ${detail}), row kept so the GC retries`);
  try {
    deps.notify?.({
      kind: "other",
      title: "Cartella di worktree non rimovibile",
      body: `${absPath}: git ha rifiutato (${cause}) e la rimozione diretta e' fallita (${detail}). La riga resta, il GC riprova.`,
      dedupeKey: `worktree-rm-failed:${absPath}`,
    });
  } catch (err) {
    console.warn("[WorktreeManager] notify failed:", err);
  }
  throw new WorktreeOperationError(`worktree folder could not be removed: ${absPath}`, detail, null);
}
