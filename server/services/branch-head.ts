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
