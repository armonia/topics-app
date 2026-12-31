/**
 * "Nothing to land" by CONTENT: a card re-delivered after another pull request
 * already squashed the same work (card 3b4b54a4, redelivered as #4281 after
 * #4160). The delivered commit is not on main by ancestry, but every file it
 * brings over the main it forked from is byte-identical on main. The proof the
 * land records as the landing is a main commit: the newest one naming the card,
 * else the head of main. Any doubt (unreadable diff, no commit) answers `null`.
 */
import { branchContentIsOnMain } from "../../scripts/lib/git/branch-status";
import type { GitRunner } from "../../scripts/lib/git/own-commits";

export type OnMainProof = { commit: string; repoPath: string };

const FULL_SHA = /^[0-9a-f]{40,64}$/;

/** The main commit standing as proof of a landing by content: the squash that names the card, else the head of main. */
async function mainProofCommit(repo: string, taskId: string, mainRef: string, runGit: GitRunner): Promise<string | null> {
  const id = taskId.slice(0, 8);
  if (id.length >= 8) {
    const named = await runGit(repo, ["log", "-1", "--format=%H", "-i", "-F", `--grep=${id}`, mainRef]);
    const sha = named.code === 0 ? named.stdout.trim() : "";
    if (FULL_SHA.test(sha)) return sha;
  }
  const head = await runGit(repo, ["rev-parse", "--verify", "--quiet", `${mainRef}^{commit}`]);
  const sha = head.code === 0 ? head.stdout.trim() : "";
  return FULL_SHA.test(sha) ? sha : null;
}

/** The proof when the delivered commit's own files are identical on `mainRef`, else null. */
export async function contentProof(
  runGit: GitRunner, repoPath: string, sha: string, mainRef: string, taskId: string,
): Promise<OnMainProof | null> {
  if (!(await branchContentIsOnMain(repoPath, sha, mainRef, runGit))) return null;
  const commit = await mainProofCommit(repoPath, taskId, mainRef, runGit);
  return commit ? { commit, repoPath } : null;
}
