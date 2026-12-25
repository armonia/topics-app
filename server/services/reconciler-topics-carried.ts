/**
 * "DID ANOTHER PULL REQUEST ALREADY BRING THIS DELIVERY TO MAIN?" A group merged as one squash leaves none of
 * the delivered commits in main, so ancestry says "outside" and merging the old branch again conflicts.
 *
 * Two proofs, both strict:
 *  - merging the commit into main leaves main's tree as it is;
 *  - when that merge conflicts, a merged pull request names the delivery's pull request by number AND holds
 *    the delivered commit itself (a group that carried an earlier head of it proves nothing).
 * Anything unreadable is "no": the delivery then goes the way it goes today.
 */
import type { GitCall } from "./branch-outside-main";

async function listedByMergedPull(run: GitCall, repoPath: string, sha: string, branch: string, mainRef: string): Promise<boolean> {
  const json = async <T>(argv: string[]): Promise<T[]> => {
    const r = await run(argv, repoPath);
    if (r.code !== 0) return [];
    try { return JSON.parse(r.out) as T[]; } catch { return []; }
  };
  const own = await json<{ number: number }>(["gh", "pr", "list", "--head", branch, "--state", "all", "--json", "number", "--limit", "10"]);
  const base = mainRef.split("/").pop()!;
  for (const { number } of own) {
    const named = new RegExp(`#${number}(?!\\d)`);
    const groups = await json<{ number: number; body?: string }>(["gh", "pr", "list", "--state", "merged", "--base", base, "--search", `${number} in:body`, "--json", "number,body", "--limit", "20"]);
    for (const group of groups) {
      if (group.number === number || !named.test(group.body ?? "")) continue;
      const commits = await run(["gh", "api", `repos/{owner}/{repo}/pulls/${group.number}/commits?per_page=100`, "--paginate", "--jq", ".[].sha"], repoPath);
      if (commits.code === 0 && commits.out.split("\n").some((c) => c.trim().startsWith(sha))) return true;
    }
  }
  return false;
}

export async function carriedByMain(run: GitCall, repoPath: string, sha: string, branch: string, mainRef: string): Promise<boolean> {
  const base = await run(["git", "merge-base", mainRef, sha], repoPath);
  if (base.code !== 0) return false;
  // A commit with no change of its own would "add nothing" to any tree: it proves nothing.
  if ((await run(["git", "diff", "--quiet", base.out.trim(), sha], repoPath)).code !== 1) return false;
  const merge = await run(["git", "merge-tree", "--write-tree", "--name-only", mainRef, sha], repoPath);
  if (merge.code === 1) return listedByMergedPull(run, repoPath, sha, branch, mainRef);
  if (merge.code !== 0) return false;
  const main = await run(["git", "rev-parse", `${mainRef}^{tree}`], repoPath);
  return main.code === 0 && merge.out.split("\n")[0]!.trim() === main.out.trim();
}
