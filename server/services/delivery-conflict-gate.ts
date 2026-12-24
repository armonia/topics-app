/**
 * A DELIVERY THAT DOES NOT MERGE INTO MAIN GOES BACK TO ITS AGENT, NOT INTO REVIEW.
 *
 * A node delivery in conflict with main used to enter review with a DIRTY pull request: GitHub does not run its
 * CI on it, the board cannot measure it, the automatic reviewer skips it and nobody sends it back (two cards in
 * one hour on 19/12). `git merge-tree --write-tree` answers without touching any checkout.
 *
 * Fail open: a fetch or a merge-tree that cannot answer (no tree line on stdout, an exit other than 1) lets the
 * delivery through; the land still refuses a branch that does not merge.
 */
import { SPAWN_TIMEOUT } from "../lib/bounded-spawn";
import type { Database } from "bun:sqlite";
import { changedBy, defaultGit, probeMerge, type Git } from "./conflict-git";
import { conflictInstructions, conflictRounds, MAX_CONFLICT_ROUNDS, recordConflictRound } from "./conflict-step";
import { markConflictResolvedByAi } from "./step-owners";
import type { TaskService } from "./tasks";
import { GENERATED_BASELINES } from "./task-automerge";

export interface GateCard {
  db: Database;
  svc: Pick<TaskService, "get">;
  taskId: string;
  /** `conflict = ai_ask`: a person says yes before what comes back lands. */
  askAfter: boolean;
}

/**
 * The message for the agent when `branch` does not merge into origin's main, or null. With a card the round
 * is counted like at the other doors; at the cap the delivery enters review, where the step stops the card.
 */
export async function conflictRefusalForBranch(repoPath: string, branch: string, card?: GateCard, git: Git = defaultGit): Promise<string | null> {
  // A fetch that fails compares against the main this machine has: stale, never wrong.
  await git(repoPath, ["fetch", "--quiet", "origin", "main"], SPAWN_TIMEOUT.write).catch(() => undefined);
  const probe = await probeMerge(git, repoPath, "origin/main", branch).catch(() => null);
  if (probe?.state !== "conflict") return null;
  const files = probe.files;
  // The land regenerates these baselines by itself: a conflict on them alone is no reason to bounce the card.
  if (files.length > 0 && files.every((f) => Object.hasOwn(GENERATED_BASELINES, f))) return null;
  const commit = (await git(repoPath, ["rev-parse", "--verify", "--quiet", `${branch}^{commit}`])).stdout.trim() || branch;
  const who = await changedBy(git, repoPath, "origin/main", commit, files, (sha) => card
    ? card.db.query("SELECT id, text AS title FROM tasks WHERE delivery_commit = ? LIMIT 1").get(sha) as { id: string; title: string } | null
    : null);
  if (!card) return conflictInstructions({ files, who, newBranch: null, switched: false });
  const round = conflictRounds(card.db, card.taskId, card.svc.get(card.taskId)?.comments ?? []);
  if (round >= MAX_CONFLICT_ROUNDS) return null;
  recordConflictRound(card.db, card.taskId, commit);
  if (card.askAfter) markConflictResolvedByAi(card.db, card.taskId);
  // The node's branch is on origin: redoing the base goes on a new one.
  const stem = branch.replace(/^origin\//, "").replace(/-r\d+$/, "");
  return conflictInstructions({ files, who, newBranch: `${stem}-r${round + 2}`, switched: false });
}
