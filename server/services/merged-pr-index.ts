/**
 * EVERY MERGED PULL REQUEST OF A REPOSITORY, BY HEAD BRANCH, read in bulk.
 *
 * The pass over the leftover branches (`leftover-branches.ts`) asked GitHub one
 * branch at a time, 30 per pass in alphabetical order, with its place kept in
 * memory: ~1900 branches without a merged pull request used up the budget and a
 * restart began again from the top, so the pass never reached them all. One
 * listing answers for every branch, and a branch without a merged pull request
 * costs nothing.
 *
 * REST, newest update first: the first read walks every page (53 on 23/12), the
 * later ones stop at the first pull request already seen.
 */
import { githubPort, spawnCapped, type Got, type QueuedPullRequest } from "./ci-evidence";

export type MergedPullRequestsByBranch = ReadonlyMap<string, QueuedPullRequest[]>;
/** The merged pull requests of the repository cloned at `repoPath`, newest first per branch. */
export type MergedPrIndex = (repoPath: string) => Promise<Got<MergedPullRequestsByBranch>>;

const PAGE_SIZE = 100;
/** A listing that never ends is not trusted. */
const MAX_PAGES = 500;
const ROW = "[.number, .updated_at, .merged_at, .merge_commit_sha, .head.ref, .head.sha, .head.repo.full_name, .base.ref, .base.repo.default_branch]";

interface Cached {
  /** Newest `updated_at` read, as GitHub wrote it: its clock, not ours. */
  seenUpTo: string;
  byNumber: Map<number, { branch: string; pr: QueuedPullRequest }>;
}

export function createMergedPrIndex(deps: { repo?: (repoPath: string) => Promise<Got<string>>; run?: typeof spawnCapped } = {}): MergedPrIndex {
  const repoOf = deps.repo ?? ((repoPath: string) => githubPort().repo(repoPath));
  const run = deps.run ?? spawnCapped;
  const cache = new Map<string, Cached>();

  return async (repoPath) => {
    const repo = await repoOf(repoPath);
    if (!repo.ok) return repo;
    const before = cache.get(repo.value);
    const byNumber = new Map(before?.byNumber);
    let seenUpTo = before?.seenUpTo ?? "";
    for (let page = 1; ; page += 1) {
      if (page > MAX_PAGES) return { ok: false, error: `more than ${MAX_PAGES} pages of closed pull requests` };
      const path = `repos/${repo.value}/pulls?state=closed&sort=updated&direction=desc&per_page=${PAGE_SIZE}&page=${page}`;
      const r = await run(["gh", "api", path, "--jq", `.[] | ${ROW} | @tsv`], repoPath);
      // A partial listing is dropped whole: what was cached before stays as it was.
      if (r.code !== 0) return { ok: false, error: `gh api ${path} exited ${r.code}: ${(r.err || r.out).trim().slice(0, 400)}` };
      const rows = r.out.split("\n").filter((l) => l.length > 0).map((l) => l.split("\t"));
      let reachedSeen = false;
      for (const [number, updatedAt, mergedAt, mergeCommit, branch, headSha, headRepo, base, main] of rows) {
        if (!number || !updatedAt || main === undefined) return { ok: false, error: `gh api ${path}: unreadable row` };
        if (before && updatedAt < before.seenUpTo) reachedSeen = true;
        if (updatedAt > seenUpTo) seenUpTo = updatedAt;
        // A fork's branch is not ours, even under the same name.
        if (!mergedAt || !mergeCommit || !branch || headRepo !== repo.value) continue;
        byNumber.set(Number(number), {
          branch,
          pr: { number: Number(number), state: "MERGED", mergeCommit, headRefOid: headSha || null, armed: false, dequeued: false, intoDefault: base !== "" && base === main },
        });
      }
      if (reachedSeen || rows.length < PAGE_SIZE) break;
    }
    cache.set(repo.value, { seenUpTo, byNumber });
    const byBranch = new Map<string, QueuedPullRequest[]>();
    for (const { branch, pr } of [...byNumber.values()].sort((a, b) => b.pr.number - a.pr.number)) {
      const list = byBranch.get(branch);
      if (list) list.push(pr);
      else byBranch.set(branch, [pr]);
    }
    return { ok: true, value: byBranch };
  };
}
