/**
 * A new attempt on the same card starts from the previous attempt's work.
 *
 * Measured over 7 days (late 2026-11): 56 cards with several attempts burned
 * 11.3M of the 19.4M card tokens. The usual loop: the agent commits, declares
 * a wait (pre-review red under load, quota), the card goes back to `todo`, and
 * the next launch opened a FRESH worktree from main with a fresh chat: the new
 * agent redid the same commit from scratch, up to nine times in a row.
 *
 * Where the new attempt's worktree comes from:
 * 1. the previous attempt's worktree, when it still exists (same branch);
 * 2. else a worktree born from the previous branch, when the branch exists;
 * 3. else from scratch, as before.
 */
import type { TaskAttempt, TaskAttemptStore } from "./task-attempts";

export interface CarriedWorktree {
  worktreeId: string;
  /** The branch the work resumes from; null = fresh worktree. */
  carriedBranch: string | null;
  /** true = the previous attempt's directory, false = a new one. */
  reused: boolean;
}

/** The latest attempt with a worktree whose work still belongs to the card. */
export function previousAttemptWithWorktree(attempts: TaskAttempt[]): TaskAttempt | null {
  const usable = attempts
    // discarded = a person picked another attempt: that work is not resumed.
    .filter((a) => a.worktreeId && a.state !== "discarded")
    .sort((a, b) => b.idx - a.idx);
  return usable[0] ?? null;
}

export async function resolveCarriedWorktree(input: {
  taskId: string;
  projectStoreId: string;
  baseBranch?: string | null;
  attempts?: TaskAttemptStore;
  createWorktree: (projectStoreId: string, opts?: { baseBranch?: string }) => Promise<string>;
  worktreeBranch?: (worktreeId: string) => string | null;
  log?: (msg: string, err?: unknown) => void;
}): Promise<CarriedWorktree> {
  const { taskId, projectStoreId, attempts, createWorktree, worktreeBranch, log } = input;
  let prev: TaskAttempt | null = null;
  try { prev = attempts ? previousAttemptWithWorktree(attempts.list(taskId)) : null; } catch { prev = null; }
  if (prev?.worktreeId) {
    let liveBranch: string | null = null;
    try { liveBranch = worktreeBranch?.(prev.worktreeId) ?? null; } catch { liveBranch = null; }
    if (liveBranch) return { worktreeId: prev.worktreeId, carriedBranch: liveBranch, reused: true };
    if (prev.branch) {
      try {
        const worktreeId = await createWorktree(projectStoreId, { baseBranch: prev.branch });
        return { worktreeId, carriedBranch: prev.branch, reused: false };
      } catch (err) {
        // Branch gone (pruned or landed): start from scratch, as before.
        log?.(`resume from branch ${prev.branch} failed for ${taskId}`, err);
      }
    }
  }
  const worktreeId = await createWorktree(projectStoreId, input.baseBranch ? { baseBranch: input.baseBranch } : undefined);
  return { worktreeId, carriedBranch: null, reused: false };
}

/** The first line the new agent reads: work exists, do not redo it. */
export function carryOverKickoffNote(branch: string): string {
  return `A previous attempt on this card already worked on branch \`${branch}\` and its commits are in your working tree. ` +
    "Read `git log main..HEAD` and the card's comments first, then continue from there: do not redo work that is already committed.\n\n";
}

/**
 * Does the previous attempt still have a live turn? Then a second launch on
 * the same card is a duplicate: two agents paid for the same work (and, with
 * the worktree carried over, in the same directory).
 */
export function liveAttemptSession(
  attempts: TaskAttempt[],
  isSessionBusy?: (sessionKey: string) => boolean,
): string | null {
  if (!isSessionBusy) return null;
  for (const a of attempts) {
    if (a.state !== "running" || !a.topicId) continue;
    const key = "topic:" + a.topicId.slice(0, 8);
    try { if (isSessionBusy(key)) return key; } catch { /* when unsure, do not block */ }
  }
  return null;
}
