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
import type { GitRunner } from "../../scripts/lib/git/own-commits";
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

/** A pull request of the branch, merged into the default branch, whose head is the branch's tip. */
export type MergedTip = { number: number; url: string; headRefOid: string; mergeCommit: string | null; mergedAt: string | null };

/**
 * `refusal` = null when nothing is to be refused; `prUrl` when a pull request exists for the branch;
 * `merged` when that pull request already brought the whole branch to main (no draft was opened).
 */
export type PublishOutcome = { refusal: string | null; prUrl?: string; merged?: MergedTip };

type OpenPullRequest = (repoPath: string, branch: string, taskId: string | null) => Promise<{ ok: true; url: string; merged?: MergedTip } | { ok: false; error: string }>;

/**
 * The merged pull request that already carries the tip of origin's branch, if any. A squash leaves the
 * branch's commits off main, so GitHub still accepts a draft for it: on 24/12/2026 #5379 was opened on the
 * same head #5361 had just merged, and got a full round of checks and review. An unreadable answer is
 * `null`: the draft is then opened as for any branch.
 */
async function mergedAtTip(port: GithubPort, cwd: string, repo: string, branch: string): Promise<MergedTip | null> {
  const merged = await port.mergedPullRequests?.(cwd, repo, branch);
  // No merged pull request (the common case): origin is not asked for its head.
  if (!merged?.ok || !merged.value.length) return null;
  const head = await port.remoteHead(cwd, branch);
  if (!head.ok || !head.value) return null;
  const pr = merged.value.find((p) => p.intoDefault === true && p.headRefOid === head.value);
  if (!pr) return null;
  return { number: pr.number, url: `https://github.com/${repo}/pull/${pr.number}`, headRefOid: head.value, mergeCommit: pr.mergeCommit, mergedAt: pr.mergedAt ?? null };
}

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
  const landed = await mergedAtTip(port, repoPath, repo.value, branch);
  if (landed) return { ok: true, url: landed.url, merged: landed };
  const title = taskId ? `board: ${branch} ${cardTag(taskId)}` : `board: ${branch}`;
  const pr = await port.draftPullRequest(
    repoPath, repo.value, branch, title,
    "Draft opened by the Topics board when the card went to review. A person marks it ready when the card lands.",
  );
  // GitHub refuses a pull request with no diff: the commits are already on the base, nothing to open.
  if (!pr.ok && /no commits between/i.test(pr.error)) return { ok: true, url: "" };
  if (!pr.ok) return { ok: false, error: pr.error };
  // Fire and forget: the review answer never waits on the cleanup of earlier rounds.
  // Once per (card, draft): each run lists up to 200 open pull requests twice, and the
  // checks gate re-enters here every 25 s while a card waits for its checks.
  const supersedeKey = taskId ? `${taskId}|${pr.value.number}` : "";
  if (taskId && branch !== CI_BASE_BRANCH && !supersededRounds.has(supersedeKey)) {
    remember(supersededRounds, supersedeKey);
    void tagAndSupersede(port, repoPath, repo.value, branch, taskId, pr.value.number)
      .then((done) => { if (!done) supersededRounds.delete(supersedeKey); })
      .catch((err) => {
        supersededRounds.delete(supersedeKey);
        console.warn("[publish-delivery] cleanup of earlier rounds failed", err);
      });
  }
  return { ok: true, url: pr.value.url };
}

/** `${taskId}|${keep}` of the cleanups already done (or running): a failed one is forgotten, so it is retried. */
const supersededRounds = new Set<string>();
const REMEMBER_CAP = 2000;

/** Adds a key to a bounded set: past the cap the oldest keys go (a Set iterates in insertion order). */
function remember(set: Set<string>, key: string): void {
  set.add(key);
  for (const old of set) {
    if (set.size <= REMEMBER_CAP) break;
    set.delete(old);
  }
}

/** Housekeeping after the draft exists: never throws, never refuses the review. `true` = done without problems. */
async function tagAndSupersede(port: GithubPort, cwd: string, repo: string, branch: string, taskId: string, keep: number): Promise<boolean> {
  try {
    const tag = cardTag(taskId);
    const open = await port.openPullRequests(cwd, repo);
    if (!open.ok) return false;
    const mine = open.ok ? open.value.find((p) => p.number === keep && p.headRefName === branch) : undefined;
    if (mine && !mine.title.includes(tag) && port.setPullRequestTitle) {
      await port.setPullRequestTitle(cwd, repo, keep, `${mine.title} ${tag}`);
    }
    const out = await closeOtherRounds(port, {
      cwd, repo, taskId, branch, baseBranch: CI_BASE_BRANCH, keep,
      comment: `Superseded by #${keep}: the card went to review again on \`${branch}\`.`,
    });
    if (out.problems.length) {
      console.warn(`[publish-delivery] cleanup of earlier rounds of ${taskId.slice(0, 8)}: ${out.problems.join("; ")}`);
      return false;
    }
    return true;
  } catch (err) {
    console.warn("[publish-delivery] cleanup of earlier rounds failed", err);
    return false;
  }
}

/**
 * SUCCESSES OF `publishDeliveryBranch`, BY TIP.
 *
 * While a card waits for its checks, the gate's long-poll re-enters the publish
 * check every 25 s, and each pass cost about five GitHub calls (two `ls-remote`,
 * up to three `gh pr list`). With 8-10 deliveries waiting that was ~100
 * connections a minute from one machine: on 18/12/2026 the home router blocked
 * GitHub for an hour and every land stopped. A success is remembered for
 * PUBLISH_CACHE_TTL_MS under its exact local tip: a new commit changes the key,
 * so the next pass checks origin again. Refusals are never remembered.
 */
export const PUBLISH_CACHE_TTL_MS = 10 * 60_000;
const publishSuccesses = new Map<string, { outcome: PublishOutcome; at: number }>();

function cachedSuccess(key: string, now: number): PublishOutcome | null {
  const hit = publishSuccesses.get(key);
  if (!hit) return null;
  if (now - hit.at < PUBLISH_CACHE_TTL_MS) return { ...hit.outcome };
  publishSuccesses.delete(key);
  return null;
}

function rememberSuccess(key: string, outcome: PublishOutcome, now: number): void {
  if (outcome.refusal !== null) return;
  for (const [k, v] of publishSuccesses) if (now - v.at >= PUBLISH_CACHE_TTL_MS) publishSuccesses.delete(k);
  publishSuccesses.set(key, { outcome: { ...outcome }, at: now });
}

/** @internal Test seam: forgets every remembered success and cleanup. */
export function resetPublishCachesForTests(): void {
  publishSuccesses.clear();
  supersededRounds.clear();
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
  // Same tip already published and its draft found within the TTL: no GitHub call at all.
  const cacheKey = [repoPath, branch, tip.stdout.trim(), commit ?? "", taskId ?? ""].join("|");
  const hit = cachedSuccess(cacheKey, Date.now());
  if (hit) return hit;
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
  const outcome: PublishOutcome = { refusal: null, ...(pr.url ? { prUrl: pr.url } : {}), ...(pr.merged ? { merged: pr.merged } : {}) };
  rememberSuccess(cacheKey, outcome, Date.now());
  return outcome;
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
