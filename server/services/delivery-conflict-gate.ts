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
import { runGit } from "../lib/run-git";
import { conflictedFiles } from "./scheduled-review-inspect";
import { GENERATED_BASELINES } from "./task-automerge";

export type ConflictGit = (cwd: string, args: string[], timeoutMs: number) => Promise<{ code: number | null; stdout: string }>;

const defaultGit: ConflictGit = (cwd, args, timeoutMs) => runGit(cwd, args, { timeoutMs });

/** The message for the agent when `branch` does not merge into origin's main, or null. */
export async function conflictRefusalForBranch(repoPath: string, branch: string, git: ConflictGit = defaultGit): Promise<string | null> {
  // A fetch that fails compares against the main this machine has: stale, never wrong.
  await git(repoPath, ["fetch", "--quiet", "origin", "main"], SPAWN_TIMEOUT.write).catch(() => undefined);
  const merge = await git(repoPath, ["merge-tree", "--write-tree", "--name-only", "origin/main", branch], SPAWN_TIMEOUT.query).catch(() => null);
  // A spawn that failed answers 1 too (see `runGit`): only a tree line on stdout is a real conflict.
  if (!merge || merge.code !== 1 || !/^[0-9a-f]{40,64}/.test(merge.stdout)) return null;
  const files = conflictedFiles(merge.stdout);
  // The land regenerates these baselines by itself: a conflict on them alone is no reason to bounce the card.
  if (files.length > 0 && files.every((f) => Object.hasOwn(GENERATED_BASELINES, f))) return null;
  return `Rifai la base su main e risolvi il conflitto: il ramo consegnato non si unisce a origin/main.${files.length ? ` File in conflitto:\n${files.map((f) => `- ${f}`).join("\n")}` : ""}\nEsegui git fetch origin main && git rebase origin/main (mai un merge di main nel ramo), risolvi durante la rebase, git rebase --continue e riconsegna.`;
}
