/**
 * THE CARD'S OWN BRANCH MUST BE ON ORIGIN WHEN THE CARD GOES TO REVIEW.
 *
 * Agents are told never to push, so a delivery's commits normally exist only in
 * this checkout. Verifiers, the CI and the land all look the branch up on
 * origin by `tasks.delivery_branch`: on 09/12/2026 several cards reached review
 * with their fix unpublished (card 02ac2a53 lists them), and in two of them the
 * same commit had been published under a different branch name, so everyone
 * searched for the wrong one. The board is the one that publishes: it pushes the
 * card's branch under the card's own name before the review is accepted, and
 * refuses the review, with the reason, when the push cannot be done.
 */
import { branchGit, ensureBranchOnOrigin, isPlainBranchName } from "./branch-on-origin";
import type { GitRunner } from "./own-commits";

/** `null` = nothing to refuse (published, or nothing to publish). Otherwise the refusal text. */
export async function publishDeliveryBranch(
  repoPath: string | null | undefined,
  branch: string,
  run: GitRunner = branchGit,
  push: typeof ensureBranchOnOrigin = ensureBranchOnOrigin,
): Promise<string | null> {
  if (!repoPath || !isPlainBranchName(branch)) return null;
  // No `origin` at all (a local-only project): there is nowhere to publish to.
  if ((await run(repoPath, ["remote", "get-url", "origin"])).code !== 0) return null;
  const tip = await run(repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  if (tip.code !== 0) return null;
  const base = (await run(repoPath, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"])).code === 0
    ? "refs/remotes/origin/main"
    : "refs/heads/main";
  const own = await run(repoPath, ["rev-list", "--count", `refs/heads/${branch}`, "--not", base]);
  // Nothing beyond main: no commit of this card can be lost.
  if (own.code === 0 && Number.parseInt(own.stdout.trim(), 10) === 0) return null;
  const result = await push(repoPath, branch, run);
  if (result.ok) return null;
  return (
    `the branch \`${branch}\` is not on origin and the board could not publish it: ${result.reason}` +
    `${result.guard ? `\n${result.guard}` : ""}. ` +
    "fix that (or say in your delivery comment why it cannot be published), THEN set status='review'"
  );
}
