/**
 * IS A SQUASH-MERGED BRANCH ON MAIN? Asked of its pull request, not of main's tip.
 *
 * GitHub's merge queue squashes, so the branch's commits are never ancestors of
 * main, and `branchStatusFromRepo` compares the branch with main AS IT IS NOW:
 * one later edit of a shared file and a landed card read "NOT merged" (9 cards
 * out of 9 on 22/12, bf70eede / PR #5063 among them), with a warning asking to
 * recover work that was already there and a local branch kept forever.
 *
 * The rule: the branch has a pull request MERGED into the default branch, and
 * every file the branch changed is identical in the merge commit, or the branch
 * replayed on main as it was just before the merge gives the merge commit's tree
 * (main had edited other lines of the same file, or renamed it). The WHOLE tree:
 * the replay moves later work to the new name, out of reach of the branch's own
 * list of files. One differing file and the branch stays, with that file named.
 * A lookup that fails proves nothing.
 */
import { fetchMergedPullRequests } from "./merged-pr-proof";
import { githubPort, type Got, type QueuedPullRequest } from "./ci-evidence";
import { branchStatusFromRepo, publishedMainRef, type BranchStatus } from "./branch-status";
import { commitIsIn, defaultRunGit, type GitRunner } from "./own-commits";
import { SPAWN_TIMEOUT } from "../lib/bounded-spawn";

export type MergedPrLookup = (repoPath: string, branch: string) => Promise<Got<QueuedPullRequest[]>>;

/** The files of a branch that its merged pull request did not put on main as they are. */
export interface MergedPrDifference {
  pr: number;
  mergeCommit: string;
  files: string[];
}

export type MergedPrVerdict =
  | { state: "on-main"; pr: number; mergeCommit: string }
  | ({ state: "differs" } & MergedPrDifference)
  /** No merged pull request, or nobody could tell. */
  | { state: "unknown" };

const lookupOnGithub: MergedPrLookup = async (repoPath, branch) => {
  const repo = await githubPort().repo(repoPath);
  return repo.ok ? fetchMergedPullRequests(repoPath, repo.value, branch) : repo;
};

/** NUL-separated paths of `git diff`, or `null` when git failed (never an empty "no difference"). */
async function diffNames(run: GitRunner, repoPath: string, range: string[], paths: string[] = []): Promise<string[] | null> {
  // `core.precomposeunicode=false`: on macOS an NFD path passed back as a pathspec would match nothing.
  // `top` and `diff.relative=false`: the names are from the repository root, `repoPath` may be below it.
  const r = await run(repoPath, [
    "-c", "core.precomposeunicode=false", "-c", "diff.relative=false", "diff", "--name-only", "-z", "--no-renames", ...range,
    "--", ...paths.map((p) => `:(top,literal)${p}`),
  ]);
  return r.code === 0 ? r.stdout.split("\0").filter((p) => p.length > 0) : null;
}

/**
 * What the merge commit holds differently from `rev` replayed on the commit before
 * it. `atTip` are the branch's own differing files, the answer when the replay cannot say.
 */
async function stillDiffering(run: GitRunner, repoPath: string, rev: string, merge: string, atTip: string[]): Promise<string[]> {
  const replay = await run(repoPath, ["merge-tree", "--write-tree", `${merge}^`, rev]);
  if (replay.code !== 0 && replay.code !== 1) return atTip;
  const files = await diffNames(run, repoPath, [replay.stdout.split("\n")[0]!.trim(), merge]);
  if (!files) return atTip;
  // Exit 1 is a conflict, and a conflicted binary keeps main's side: no difference proves nothing.
  return replay.code === 1 && files.length === 0 ? atTip : files;
}

/**
 * What to replay: the branch, or the merged head when the branch is only behind it
 * (commits added to the pull request elsewhere are not work missing from main).
 */
async function replayed(run: GitRunner, repoPath: string, tip: string, head: string | null): Promise<string> {
  if (!head) return tip;
  return (await run(repoPath, ["merge-base", "--is-ancestor", tip, head])).code === 0 ? head : tip;
}

/** The merge commit is in this clone and on the published main; one fetch when it is not (yet). */
async function mergeCommitOnMain(run: GitRunner, repoPath: string, sha: string): Promise<boolean> {
  const isIn = async () => (await commitIsIn(repoPath, sha, await publishedMainRef(repoPath, run), { runGit: run })) === true;
  if (await isIn()) return true;
  await run(repoPath, ["fetch", "--quiet", "--no-tags", "origin"], { timeoutMs: SPAWN_TIMEOUT.write });
  return isIn();
}

/** What the merged pull requests of `branch` say about the work on it. */
export async function checkMergedPr(
  repoPath: string,
  branch: string,
  opts: { lookup?: MergedPrLookup; run?: GitRunner } = {},
): Promise<MergedPrVerdict> {
  const run = opts.run ?? defaultRunGit;
  const got = await (opts.lookup ?? lookupOnGithub)(repoPath, branch)
    .catch((e: unknown): Got<QueuedPullRequest[]> => ({ ok: false, error: String(e) }));
  if (!got.ok) return { state: "unknown" };
  const tip = `refs/heads/${branch}`;
  let verdict: MergedPrVerdict = { state: "unknown" };
  // Newest first. Any of them may carry the branch: a later pull request of the same
  // branch must not hide the one that did (card f7778c9f).
  for (const pr of got.value) {
    if (pr.state !== "MERGED" || pr.intoDefault !== true || !pr.mergeCommit) continue;
    const merge = pr.mergeCommit;
    if (!(await mergeCommitOnMain(run, repoPath, merge))) continue;
    const base = await run(repoPath, ["merge-base", `${merge}^`, tip]);
    if (base.code !== 0) continue;
    const from = base.stdout.trim();
    const onBranch = await diffNames(run, repoPath, [from, tip]);
    if (!onBranch) continue;
    // Also what the merged head had changed: a commit added later that takes a change
    // back leaves that file equal to the base, and absent from the list above.
    const onHead = pr.headRefOid ? (await diffNames(run, repoPath, [from, pr.headRefOid])) ?? [] : [];
    const changed = [...new Set([...onBranch, ...onHead])];
    // An empty list is not a proof.
    if (changed.length === 0) continue;
    const atTip = await diffNames(run, repoPath, [tip, merge], changed);
    if (!atTip) continue;
    const files = atTip.length === 0
      ? atTip
      : await stillDiffering(run, repoPath, await replayed(run, repoPath, tip, pr.headRefOid), merge, atTip);
    if (files.length === 0) return { state: "on-main", pr: pr.number, mergeCommit: merge };
    if (verdict.state === "unknown") verdict = { state: "differs", pr: pr.number, mergeCommit: merge, files };
  }
  return verdict;
}

/** The sentence a warning adds when the pull request was merged and some files are not in it. */
export function differenceNote(d: MergedPrDifference): string {
  const shown = d.files.slice(0, 10).map((f) => `\`${f}\``).join(", ");
  const rest = d.files.length > 10 ? ` e altri ${d.files.length - 10}` : "";
  return `la PR #${d.pr} è unita (\`${d.mergeCommit.slice(0, 10)}\`), ma ${d.files.length === 1 ? "questo file è diverso" : "questi file sono diversi"} dal commit di unione: ${shown}${rest}`;
}

/**
 * The branch status the cleanups read: `branchStatusFromRepo`, then the merged pull
 * request for a branch that looks outside main. `note` answers for the last
 * `status` asked of the same branch.
 */
export function createMergedBranchReader(opts: { lookup?: MergedPrLookup; run?: GitRunner } = {}) {
  const differences = new Map<string, MergedPrDifference>();
  const key = (repoPath: string, branch: string) => `${repoPath}\0${branch}`;
  return {
    async status(repoPath: string, branch: string | null): Promise<BranchStatus> {
      const status = await branchStatusFromRepo(repoPath, branch);
      if (!branch) return status;
      differences.delete(key(repoPath, branch));
      if (status !== "unmerged") return status;
      const verdict = await checkMergedPr(repoPath, branch, opts);
      if (verdict.state === "on-main") return "merged";
      if (verdict.state === "differs") differences.set(key(repoPath, branch), verdict);
      return status;
    },
    note(repoPath: string | null | undefined, branch: string | null | undefined): string | null {
      const differs = repoPath && branch ? differences.get(key(repoPath, branch)) : undefined;
      return differs ? differenceNote(differs) : null;
    },
  };
}
