/** The commit a delivered branch points at now: local ref first, then `origin`'s. `null` = could not tell. */
import { existsSync } from "node:fs";
import { spawnCapped } from "./ci-evidence";

export async function branchHead(repoPath: string, branch: string): Promise<string | null | undefined> {
  // No checkout on this machine: there is nothing to ask, and nothing a land could merge either.
  if (!existsSync(repoPath)) return undefined;
  for (const ref of [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`]) {
    const r = await spawnCapped(["git", "rev-parse", "--verify", "--quiet", `${ref}^{commit}`], repoPath);
    if (r.code === 0) return r.out.trim() || null;
    if (r.code !== 1) return null;
  }
  // No such ref here (a node's branch not fetched, a deleted one): nothing to compare against.
  return undefined;
}

/**
 * The branch head after taking in what a person pushed: fetches the branch from `origin` and moves the local
 * one forward to it. A rewritten branch (a rebase pushed from elsewhere) is taken only when the local branch
 * never was at that commit and still sits on the delivered one. Uncommitted files are never overwritten:
 * git refuses the move and the local head stays.
 */
export async function syncBranchHead(repoPath: string, branch: string, delivered: string): Promise<string | null | undefined> {
  if (!existsSync(repoPath)) return undefined;
  const git = (...args: string[]) => spawnCapped(["git", ...args], repoPath);
  const local = `refs/heads/${branch}`;
  const remote = `refs/remotes/origin/${branch}`;
  if ((await git("remote", "get-url", "origin")).code === 0) await git("fetch", "--quiet", "origin", `+${local}:${remote}`);
  const at = async (ref: string) => (await git("rev-parse", "--verify", "--quiet", `${ref}^{commit}`)).out.trim();
  const [mine, theirs] = [await at(local), await at(remote)];
  if (!mine || !theirs || mine === theirs) return branchHead(repoPath, branch);
  if ((await git("merge-base", "--is-ancestor", theirs, mine)).code === 0) return mine;
  const forward = (await git("merge-base", "--is-ancestor", mine, theirs)).code === 0;
  if (!forward) {
    const seen = (await git("reflog", "show", "--format=%H", local)).out.split("\n");
    // No reflog to tell (`mine` missing from it) reads as "cannot say": the local branch stays.
    if (mine !== delivered || !seen.includes(mine) || seen.includes(theirs)) return mine;
  }
  const worktrees = (await git("worktree", "list", "--porcelain")).out.split("\n\n");
  const checkout = worktrees.find((w) => w.split("\n").includes(`branch ${local}`))?.split("\n")[0]?.replace(/^worktree /, "");
  if (checkout) await spawnCapped(["git", ...(forward ? ["merge", "--ff-only", "--quiet"] : ["reset", "--keep", "--quiet"]), theirs], checkout);
  else await git("update-ref", local, theirs, mine);
  return await at(local) || null;
}
