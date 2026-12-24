/**
 * "IS THE WHOLE DELIVERED BRANCH ON MAIN?", asked by exact commit.
 *
 * A merged pull request, or a delivered commit inside main, says nothing about
 * what was committed on the branch afterwards: on 23/12 card b570d9b4 was closed
 * while a second piece of it was still outside main. So every tip of the branch
 * (local and on origin) and the delivered commit must each be inside main, or
 * inside the head of a pull request merged into it (a squash leaves no ancestor).
 */
export type GitCall = (argv: string[], cwd: string) => Promise<{ code: number; out: string; err: string }>;

/** The first commit found outside main; null = all of it is on main; undefined = cannot tell. */
export async function commitOutsideMain(
  run: GitCall,
  repoPath: string,
  branch: string,
  delivered: string | null,
  mainRef: string,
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
    const inMain = await run(["git", "merge-base", "--is-ancestor", tip, mainRef], repoPath);
    if (inMain.code === 0) continue;
    const merged = await mergedHeads();
    if (!merged) return undefined;
    if (merged.includes(tip)) continue;
    let covered = false;
    for (const head of merged) {
      if ((await run(["git", "merge-base", "--is-ancestor", tip, head], repoPath)).code === 0) { covered = true; break; }
    }
    if (covered) continue;
    // 1 = verified "not an ancestor"; anything else is git not knowing the commit.
    return inMain.code === 1 ? tip : undefined;
  }
  return null;
}
