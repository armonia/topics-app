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
 * replaying the branch on main as it was just before the merge gives the tree of
 * the merge commit: nothing on the branch is missing from it, whatever main did
 * around it. The WHOLE tree is compared, not the paths the branch touched: main
 * may have renamed a file or moved a folder, and the replay puts later work under
 * the new name. A path the replay conflicts on counts too. One difference and the
 * branch stays, with that file named. A lookup that fails proves nothing.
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

// `core.precomposeunicode=false`: on macOS an NFD path passed back to git would match nothing.
const RAW_PATHS = ["-c", "core.precomposeunicode=false"];

const nulPaths = (out: string) => out.split("\0").filter((p) => p.length > 0);

/** NUL-separated paths of `git diff`, or `null` when git failed (never an empty "no difference"). */
async function diffNames(run: GitRunner, repoPath: string, range: string[]): Promise<string[] | null> {
  const r = await run(repoPath, [...RAW_PATHS, "diff", "--name-only", "-z", "--no-renames", ...range, "--"]);
  return r.code === 0 ? nulPaths(r.stdout) : null;
}

/**
 * The paths where the branch replayed on the commit before the merge is not what
 * the merge commit holds, or `null` when git could not tell.
 *
 * A file that the tip and the merge commit both hold, identical, is on main even
 * when the replay disagrees: a rebase merge puts the branch's earlier commits in
 * `merge^`, and replaying them conflicts with the branch's own later lines.
 */
async function missingFromMerge(run: GitRunner, repoPath: string, tip: string, merge: string): Promise<string[] | null> {
  // Exit 1 is a conflict. A modify/delete conflict can leave the tree equal to the
  // merge commit, so the conflicted paths are read as well as the tree.
  const replay = await run(repoPath, [...RAW_PATHS, "merge-tree", "--write-tree", "--name-only", "-z", `${merge}^`, tip]);
  if (replay.code !== 0 && replay.code !== 1) return null;
  // Tree id, conflicted paths, an empty field, then messages.
  const [tree, ...rest] = replay.stdout.split("\0");
  const conflicted = rest.slice(0, Math.max(0, rest.indexOf("")));
  const offTree = await diffNames(run, repoPath, [tree!.trim(), merge]);
  if (!offTree) return null;
  const candidates = [...new Set([...offTree, ...conflicted])];
  if (candidates.length === 0) return [];
  const offTip = await diffNames(run, repoPath, [tip, merge]);
  if (!offTip) return null;
  const unlike = new Set(offTip);
  // Not listed by the diff: identical on both sides, or absent from both.
  const listed = await run(repoPath, [...RAW_PATHS, "ls-tree", "-r", "-z", "--name-only", tip]);
  if (listed.code !== 0) return null;
  const inTip = new Set(nulPaths(listed.stdout));
  return candidates.filter((p) => unlike.has(p) || !inTip.has(p));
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
    const files = await missingFromMerge(run, repoPath, tip, merge);
    if (!files) continue;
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
