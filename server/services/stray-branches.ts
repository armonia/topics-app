/**
 * COMMITS THAT LIVE ONLY ON ANOTHER LOCAL BRANCH ARE NOT A DELIVERY.
 *
 * The board publishes and lands the card's own branch and nothing else. An
 * agent is told never to push, so when it switches its worktree to a branch of
 * its own naming and commits the real fix there, that work never leaves the
 * machine: on 09/12/2026 (card 38a463d0) the fix sat on a local branch while
 * the delivered branch carried only a copy of a script, and a person had to
 * republish it by hand.
 *
 * The worktree's HEAD reflog records every branch it was switched to. This
 * names the ones that hold commits the delivered branch (and origin's default
 * branch) does not, so the move to review can be refused with the list.
 */
import { SPAWN_TIMEOUT } from "../../scripts/lib/git/bounded-spawn";
import { runGit } from "../../scripts/lib/git/run-git";
import type { GitRunner } from "../../scripts/lib/git/own-commits";
import { isPlainBranchName } from "./branch-on-origin";

export interface StrayBranch {
  branch: string;
  /** Commits on that branch that neither the delivered branch nor origin's default branch has. */
  ahead: number;
}

const gitQuiet: GitRunner = (cwd, args) =>
  runGit(cwd, args, { timeoutMs: SPAWN_TIMEOUT.query, env: { GIT_TERMINAL_PROMPT: "0" } });

/** Branch names a reflog subject list says HEAD moved from or to. */
export function branchesFromReflog(subjects: string): string[] {
  const names = new Set<string>();
  for (const line of subjects.split("\n")) {
    const m = /^checkout: moving from (\S+) to (\S+)$/.exec(line.trim());
    if (!m) continue;
    for (const name of [m[1]!, m[2]!]) if (isPlainBranchName(name)) names.add(name);
  }
  return [...names];
}

/**
 * Local branches this worktree visited that carry commits outside the
 * delivered branch. `null` = could not be read (the gate then lets it pass).
 */
export async function strayBranches(
  worktreePath: string,
  deliveredBranch: string,
  run: GitRunner = gitQuiet,
): Promise<StrayBranch[] | null> {
  const log = await run(worktreePath, ["reflog", "show", "--format=%gs", "HEAD"]);
  if (log.code !== 0) return null;
  const found: StrayBranch[] = [];
  for (const branch of branchesFromReflog(log.stdout)) {
    if (branch === deliveredBranch) continue;
    if ((await run(worktreePath, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).code !== 0) continue;
    const base = (await run(worktreePath, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"])).code === 0
      ? "refs/remotes/origin/main"
      : "refs/heads/main";
    const count = await run(worktreePath, ["rev-list", "--count", `refs/heads/${branch}`, "--not", `refs/heads/${deliveredBranch}`, base]);
    if (count.code !== 0) return null;
    const ahead = Number.parseInt(count.stdout.trim(), 10);
    if (ahead > 0) found.push({ branch, ahead });
  }
  return found;
}

/** The refusal text for the move to review. */
export function strayBranchesReason(deliveredBranch: string, stray: readonly StrayBranch[]): string {
  const list = stray.map((s) => `${s.branch} (${s.ahead} commit)`).join(", ");
  return (
    `commits only on another local branch: ${list}. The board publishes and lands only your branch ` +
    `\`${deliveredBranch}\`, and nobody pushes the others, so that work would never leave this machine. ` +
    "bring those commits into your branch (git merge or cherry-pick), THEN set status='review'"
  );
}
