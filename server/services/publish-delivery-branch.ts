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
 * refuses the review, with the reason, when the push cannot be done. The same
 * check runs for a delivery that came back from a node, and a project can say
 * (`projects.publish_mode`) that it is published another way.
 */
import type { PublishMode } from "../../shared/types";
import { branchGit, ensureBranchOnOrigin, isPlainBranchName } from "./branch-on-origin";
import { CI_BASE_BRANCH, githubPort, type GithubPort } from "./ci-evidence";
import { cardTag, closeOtherRounds } from "./ci-supersede";
import type { GitRunner } from "./own-commits";
import { isNodeMirror } from "./node-child-run";
import type { Task } from "./task-shapes";

/**
 * A node's mirror of an origin card is never published from the node. The node runs
 * agent code and holds no GitHub credential by design, so its push always fails and
 * the review was refused forever (cards e2855f66, e36720a5 on 14/12/2026, retried every
 * hour). The delivery travels back to the origin as a bundle, and the origin runs this
 * same publish check on it before review (`publishNodeDelivery`).
 */
export function publishedByOrigin(card: Pick<Task, "claudeTaskId">): boolean {
  return isNodeMirror(card);
}

/** `refusal` = null when nothing is to be refused; `prUrl` when a pull request exists for the branch. */
export type PublishOutcome = { refusal: string | null; prUrl?: string };

type OpenPullRequest = (repoPath: string, branch: string, taskId: string | null) => Promise<{ ok: true; url: string } | { ok: false; error: string }>;

/**
 * The pull request of the branch (found, or opened as a draft), through the same `gh` port the CI evidence uses.
 *
 * The title carries the card tag, the only link `closeOtherRounds` follows from
 * a pull request back to its card: the drafts this opened as plain
 * `board: <branch>` were invisible to every later round, and one card had 19 of
 * them open on 14/12/2026. A draft found without the tag (opened before this
 * fix) is titled, and once the round's draft exists the card's drafts of
 * earlier rounds are closed.
 */
export async function openDraftPullRequest(
  repoPath: string, branch: string, taskId: string | null, port: GithubPort = githubPort(),
): ReturnType<OpenPullRequest> {
  const repo = await port.repo(repoPath);
  // Not a GitHub origin: no pull request exists to open, and that is not the card's fault.
  if (!repo.ok) return { ok: true, url: "" };
  const title = taskId ? `board: ${branch} ${cardTag(taskId)}` : `board: ${branch}`;
  const pr = await port.draftPullRequest(
    repoPath, repo.value, branch, title,
    "Draft opened by the Topics board when the card went to review. A person marks it ready when the card lands.",
  );
  // GitHub refuses a pull request with no diff: the commits are already on the base, nothing to open.
  if (!pr.ok && /no commits between/i.test(pr.error)) return { ok: true, url: "" };
  if (!pr.ok) return { ok: false, error: pr.error };
  // Fire and forget: the review answer never waits on the cleanup of earlier rounds.
  if (taskId && branch !== CI_BASE_BRANCH) {
    void tagAndSupersede(port, repoPath, repo.value, branch, taskId, pr.value.number)
      .catch((err) => console.warn("[publish-delivery] cleanup of earlier rounds failed", err));
  }
  return { ok: true, url: pr.value.url };
}

/** Housekeeping after the draft exists: never throws, never refuses the review. */
async function tagAndSupersede(port: GithubPort, cwd: string, repo: string, branch: string, taskId: string, keep: number): Promise<void> {
  try {
    const tag = cardTag(taskId);
    const open = await port.openPullRequests(cwd, repo);
    const mine = open.ok ? open.value.find((p) => p.number === keep && p.headRefName === branch) : undefined;
    if (mine && !mine.title.includes(tag) && port.setPullRequestTitle) {
      await port.setPullRequestTitle(cwd, repo, keep, `${mine.title} ${tag}`);
    }
    const out = await closeOtherRounds(port, {
      cwd, repo, taskId, branch, baseBranch: CI_BASE_BRANCH, keep,
      comment: `Superseded by #${keep}: the card went to review again on \`${branch}\`.`,
    });
    if (out.problems.length) console.warn(`[publish-delivery] cleanup of earlier rounds of ${taskId.slice(0, 8)}: ${out.problems.join("; ")}`);
  } catch (err) {
    console.warn("[publish-delivery] cleanup of earlier rounds failed", err);
  }
}

export async function publishDeliveryBranch(
  repoPath: string | null | undefined,
  branch: string,
  mode: PublishMode = "github",
  run: GitRunner = branchGit,
  push: typeof ensureBranchOnOrigin = ensureBranchOnOrigin,
  openPr: OpenPullRequest = openDraftPullRequest,
  commit: string | null = null,
  taskId: string | null = null,
): Promise<PublishOutcome> {
  if (mode === "none" || !repoPath || !isPlainBranchName(branch)) return { refusal: null };
  const tip = await run(repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  if (tip.code !== 0) {
    // No local ref: a delivery is fine only if origin still has the branch (and the commit the card recorded).
    if (mode !== "github" || (await run(repoPath, ["remote", "get-url", "origin"])).code !== 0) return { refusal: null };
    const remote = await run(repoPath, ["ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${branch}`]);
    if (remote.code !== 0) return { refusal: `the branch \`${branch}\` exists neither in this checkout nor on origin: the delivery cannot be found. publish the work under that name, THEN set status='review'` };
    return commitRefusal(repoPath, branch, commit, run);
  }
  if (mode === "publish-script") {
    // The project is published by its own script from the local main: the board never pushes the branch.
    const onMain = await run(repoPath, ["merge-base", "--is-ancestor", `refs/heads/${branch}`, "refs/heads/main"]);
    return onMain.code === 0
      ? { refusal: null }
      : { refusal: `the commits of \`${branch}\` are not on the local main, and this project is published from main. merge them there and run the project's publish script, THEN set status='review'` };
  }
  // No `origin` at all (a local-only project): there is nowhere to publish to.
  if ((await run(repoPath, ["remote", "get-url", "origin"])).code !== 0) return { refusal: null };
  const base = (await run(repoPath, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"])).code === 0
    ? "refs/remotes/origin/main"
    : "refs/heads/main";
  const own = await run(repoPath, ["rev-list", "--count", `refs/heads/${branch}`, "--not", base]);
  // Nothing beyond main: no commit of this card can be lost.
  if (own.code === 0 && Number.parseInt(own.stdout.trim(), 10) === 0) return { refusal: null };
  const result = await push(repoPath, branch, run);
  if (!result.ok) {
    return {
      refusal:
        `the branch \`${branch}\` is not on origin and the board could not publish it: ${result.reason}` +
        `${result.guard ? `
${result.guard}` : ""}. ` +
        "fix that (or say in your delivery comment why it cannot be published), THEN set status='review'",
    };
  }
  const unreachable = await commitRefusal(repoPath, branch, commit, run);
  if (unreachable.refusal) return unreachable;
  const pr = await openPr(repoPath, branch, taskId);
  if (!pr.ok) return { refusal: `the branch \`${branch}\` is on origin but its pull request could not be opened: ${pr.error}. fix that, THEN set status='review'` };
  return pr.url ? { refusal: null, prUrl: pr.url } : { refusal: null };
}

/** Refuses when the card's recorded delivery commit is not on the origin branch (nor on origin/main). */
async function commitRefusal(repoPath: string, branch: string, commit: string | null, run: GitRunner): Promise<PublishOutcome> {
  if (!commit || !/^[0-9a-f]{7,64}$/i.test(commit)) return { refusal: null };
  const listed = await run(repoPath, ["ls-remote", "--heads", "origin", `refs/heads/${branch}`]);
  const originTip = listed.stdout.trim().split(/\s+/)[0] ?? "";
  const reaches = async (ref: string) => (await run(repoPath, ["merge-base", "--is-ancestor", commit, ref])).code === 0;
  if (originTip && (originTip.startsWith(commit) || await reaches(originTip))) return { refusal: null };
  if (await reaches("refs/remotes/origin/main")) return { refusal: null };
  return { refusal: `the delivery commit ${commit.slice(0, 8)} is not on origin (branch \`${branch}\`): publish it, THEN set status='review'` };
}
