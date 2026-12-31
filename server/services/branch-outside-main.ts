/**
 * "IS THE WHOLE DELIVERED BRANCH ON MAIN?", asked by exact commit.
 *
 * A merged pull request, or a delivered commit inside main, says nothing about
 * what was committed on the branch afterwards: on 23/12 card b570d9b4 was closed
 * while a second piece of it was still outside main. So every tip of the branch
 * (local and on origin) and the delivered commit must each be inside main, or
 * inside the head of a pull request merged into it (a squash leaves no ancestor).
 * A merge that only brings main into the branch (the board's realign before a
 * land) is no work of the card: its first parent is judged instead.
 */
import { publishedMainRef, publishMainDisabled } from "../../scripts/lib/git/branch-status";
import { integrationBranch } from "../../scripts/lib/git/integration-branch";

export type GitCall = (argv: string[], cwd: string) => Promise<{ code: number; out: string; err: string }>;

/** Rewritten by the board itself inside a realign merge (`refreshMigrationsManifest`). */
const REGENERATED_IN_MERGE = new Set(["scripts/lib/db/migrations-embedded.ts"]);

/** The first parent of `sha` when it is a merge that adds nothing but main to it; null otherwise. */
async function behindMainMerge(run: GitCall, repoPath: string, sha: string, mainRef: string): Promise<string | null> {
  const listed = await run(["git", "rev-list", "--parents", "-n", "1", sha], repoPath);
  const [, first, second, ...more] = listed.out.trim().split(/\s+/);
  if (listed.code !== 0 || !first || !second || more.length) return null;
  if ((await run(["git", "merge-base", "--is-ancestor", second, mainRef], repoPath)).code !== 0) return null;
  // What git merges by itself: a commit that differs carries something a hand wrote (a conflict resolved, an edit).
  const auto = await run(["git", "merge-tree", "--write-tree", "--name-only", first, second], repoPath);
  if (auto.code !== 0 && auto.code !== 1) return null;
  const [tree, ...rest] = auto.out.split("\n");
  const end = rest.indexOf("");
  const conflicted = auto.code === 1 ? rest.slice(0, end < 0 ? rest.length : end) : [];
  const differs = await run(["git", "diff", "--name-only", tree!.trim(), `${sha}^{tree}`], repoPath);
  if (differs.code !== 0) return null;
  const own = [...conflicted, ...differs.out.split("\n")].map((f) => f.trim()).filter(Boolean);
  return own.every((f) => REGENERATED_IN_MERGE.has(f)) ? first : null;
}

/**
 * `commitOutsideMain` against the published main, read from origin first: a train
 * may have brought the rest of the branch since the last fetch. A commit found
 * outside a main that could not be refreshed proves nothing: undefined.
 */
export async function outsidePublishedMain(
  run: GitCall,
  repoPath: string,
  branch: string,
  delivered: string | null,
): Promise<string | null | undefined> {
  const fetched = (await publishMainDisabled(repoPath))
    || (await run(["git", "fetch", "--quiet", "--no-tags", "origin", await integrationBranch(repoPath)], repoPath)).code === 0;
  const mainRef = await publishedMainRef(repoPath);
  const outside = await commitOutsideMain(run, repoPath, branch, delivered, mainRef);
  // A local main is not fetched from anywhere: what it lacks, it lacks.
  return outside && !fetched && mainRef.startsWith("refs/remotes/") ? undefined : outside;
}

/** The first commit found outside main; null = all of it is on main; undefined = cannot tell. */
export async function commitOutsideMain(
  run: GitCall,
  repoPath: string,
  branch: string,
  delivered: string | null,
  mainRef: string,
  /** Main already holds what this commit brings, under other commits. */
  carried?: (sha: string) => Promise<boolean>,
): Promise<string | null | undefined> {
  const tips = new Set<string>(delivered ? [delivered] : []);

  const local = await run(["git", "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], repoPath);
  if (local.code === 0) tips.add(local.out.trim());
  else if (local.code !== 1) return undefined;

  // `ls-remote`, not the tracking ref: what was pushed from another machine may never have been fetched.
  const origin = await run(["git", "remote", "get-url", "origin"], repoPath);
  if (origin.code === 0) {
    const remote = await run(["git", "ls-remote", "origin", `refs/heads/${branch}`], repoPath);
    if (remote.code !== 0) return undefined;
    const sha = remote.out.trim().split(/\s+/)[0];
    if (sha) tips.add(sha);
  } else if (!/no such remote/i.test(origin.err)) return undefined;

  let heads: string[] | undefined;
  const mergedHeads = async (): Promise<string[] | undefined> => {
    if (heads) return heads;
    if (origin.code !== 0 || !/github\.com/i.test(origin.out)) return (heads = []);
    const r = await run(["gh", "pr", "list", "--head", branch, "--state", "merged", "--base", mainRef.split("/").pop()!, "--json", "headRefOid", "--limit", "20"], repoPath);
    if (r.code !== 0) return undefined;
    try { return (heads = (JSON.parse(r.out) as Array<{ headRefOid?: string }>).flatMap((p) => (p.headRefOid ? [p.headRefOid] : []))); }
    catch { return undefined; }
  };

  for (const tip of tips) {
    for (let at: string = tip; ; ) {
      const inMain = await run(["git", "merge-base", "--is-ancestor", at, mainRef], repoPath);
      if (inMain.code === 0) break;
      if (inMain.code === 1 && await carried?.(at)) break;
      const merged = await mergedHeads();
      if (!merged) return undefined;
      if (merged.includes(at)) break;
      let covered = false;
      for (const head of merged) {
        if ((await run(["git", "merge-base", "--is-ancestor", at, head], repoPath)).code === 0) { covered = true; break; }
      }
      if (covered) break;
      const before = await behindMainMerge(run, repoPath, at, mainRef);
      if (before) { at = before; continue; }
      // 1 = verified "not an ancestor"; anything else is git not knowing the commit.
      return inMain.code === 1 ? tip : undefined;
    }
  }
  return null;
}
