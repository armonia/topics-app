/**
 * AN APPROVAL CLOSES A CARD ONLY OVER A DELIVERY THAT EXISTS.
 *
 * 18/12, card 09047c0e: a reviewer approved with `POST …/review` and the card
 * closed `done`. Its `delivery_branch` (`topics/fugitive-cricket`) did not
 * exist on origin, its `delivery_commit` was empty, and the work sat on
 * another branch whose PR had been closed unmerged. The land had nothing to
 * carry and closed the card as made: the work was orphaned until someone
 * reopened it by hand.
 *
 * So, before an approve may close or land a card that names a delivery branch:
 * - an empty `delivery_commit` is refused ONLY when the card already delivered
 *   code that is not on main: an earlier branch of its own with commits above
 *   main, an earlier delivered commit main does not contain, or a pull request
 *   of one of its branches (even a closed one) whose head main does not
 *   contain. The refusal says where that work is (`priorWorkMissingReason`).
 *   Without such a trace an empty commit is a reply-only or measure-only card
 *   (no code by nature): it closes as it always did;
 * - a delivered commit already contained in main is fine (the work is on main,
 *   proven by a commit that contains it), unless the branch holds a LATER commit main lacks
 *   (card b570d9b4, 23/12: closed by hand with its second piece still outside);
 * - otherwise a delivery branch origin does not have is refused, and so is a
 *   delivered commit contained neither in the branch nor in main.
 *
 * Only a DEFINITE answer refuses: a project with no checkout here, no origin
 * remote, or a git that timed out is "unknown" and does not block (the land
 * behind it still has its own checks). `superseded` and a land a board already
 * witnessed on main never reach this guard.
 */
import { SPAWN_TIMEOUT } from "../../scripts/lib/git/bounded-spawn";
import { runGit } from "../../scripts/lib/git/run-git";
import { isPlainBranchName } from "./branch-on-origin";
import { commitOutsideMain, type GitCall } from "./branch-outside-main";
import { repoFromRemote, spawnCapped } from "./ci-evidence";
import type { GitRunner } from "../../scripts/lib/git/own-commits";

/** `true`/`false` = git answered; `null` = nobody could tell. */
export interface DeliveryFacts {
  branchOnOrigin: boolean | null;
  commitInBranch: boolean | null;
  commitInMain: boolean | null;
  /** With the commit on main: another commit of the branch that is not. */
  outsideMain?: string | null;
}

export type DeliveryProbe = (projectId: string, branch: string, commit: string) => Promise<DeliveryFacts>;

export const DELIVERY_MISSING_CODE = "delivery_missing";
const PREFIX = "consegna mancante";

/** Where a card's earlier code lives, when it is not on main. */
export interface PriorWork {
  /** Human words (in the board's language) for the place: the earlier branch with its commit count, or the PR and its state. */
  where: string;
}

/**
 * Asks git (and GitHub) whether the card already delivered code that main does not contain.
 * `null` = no such trace found, or nobody could tell: it does not refuse.
 */
export type PriorWorkProbe = (projectId: string, card: PriorWorkQuery) => Promise<PriorWork | null>;

export interface PriorWorkQuery {
  /** The branch the approve is about (a PR of it with commits counts too). */
  deliveryBranch: string;
  /** The card's earlier branches: `prior_branch` and `past_delivery_branches`, as `land.ts`/`status.ts` keep them. */
  earlierBranches: string[];
  /** The tip a reject sent back (`prior_commit`). */
  priorCommit: string | null;
}

export interface DeliveryGuardTask {
  projectId: string;
  deliveryBranch?: string | null;
  deliveryCommit?: string | null;
  priorBranch?: string | null;
  pastDeliveryBranches?: string[] | null;
  priorCommit?: string | null;
}

/** The card's earlier branches, without the one being approved and without duplicates. */
export function earlierBranchesOf(task: Pick<DeliveryGuardTask, "deliveryBranch" | "priorBranch" | "pastDeliveryBranches">): string[] {
  const current = task.deliveryBranch?.trim();
  const out: string[] = [];
  for (const b of [task.priorBranch, ...(task.pastDeliveryBranches ?? [])]) {
    const name = b?.trim();
    if (name && name !== current && !out.includes(name)) out.push(name);
  }
  return out;
}

/**
 * An empty `delivery_commit` has two readings, and only one is a missing delivery.
 *
 * A reply-only or measure-only card still runs in a worktree on a branch: the
 * capture reads it, finds no commit of its own and records `commit: null`. That
 * card has no code by nature (`hasCodeToLand` is false): it closes as it always
 * did, and its branch is never pushed (`publishDeliveryBranch` skips a branch
 * with nothing beyond main), so asking origin for it would refuse it falsely.
 *
 * Card 09047c0e is the other reading: an empty commit on `fugitive-cricket`
 * while the card's code sat on `burly-stable`, an EARLIER branch of the same
 * card, with its PR closed unmerged. What tells them apart is not the empty
 * commit but the card's history: a missing delivery is an empty commit over
 * earlier code of the card that main does not have.
 */
export async function priorWorkMissingReason(task: DeliveryGuardTask, probe: PriorWorkProbe): Promise<string | null> {
  const branch = task.deliveryBranch?.trim();
  if (!branch || task.deliveryCommit?.trim()) return null;
  let found: PriorWork | null;
  try {
    found = await probe(task.projectId, {
      deliveryBranch: branch,
      earlierBranches: earlierBranchesOf(task),
      priorCommit: task.priorCommit?.trim() || null,
    });
  } catch (err) {
    console.warn("[review] prior-work probe failed for", branch, err);
    return null;
  }
  if (!found) return null;
  return `${PREFIX}: la card non ha nessun commit consegnato (delivery_commit vuoto) sul ramo \`${branch}\`, ma ha già consegnato codice che non è su main: ${found.where}`;
}

/**
 * A card with NO branch and NO commit recorded, whose history names a branch other than the one a
 * reject sent back: a later round's delivery was never written on the row (card 8a6718f0), and the
 * approve would close the card without it. `prior_branch` alone is not asked about: the approve
 * restores it as the delivery. `null` = nothing of the card is outside main, or nobody could tell.
 */
export async function unrecordedWorkReason(task: DeliveryGuardTask, probe: PriorWorkProbe): Promise<string | null> {
  if (task.deliveryBranch?.trim() || task.deliveryCommit?.trim()) return null;
  const later = earlierBranchesOf(task).filter((b) => b !== task.priorBranch?.trim());
  if (later.length === 0) return null;
  let found: PriorWork | null;
  try {
    found = await probe(task.projectId, { deliveryBranch: "", earlierBranches: later, priorCommit: null });
  } catch (err) {
    console.warn("[review] prior-work probe failed for a card with no delivery", err);
    return null;
  }
  if (!found) return null;
  return `${PREFIX}: la card non ha registrato nessun ramo né commit, ma ha consegnato codice che non è su main: ${found.where}`;
}

/** The refusal text for an approve, or `null` when the delivery holds. */
export async function deliveryMissingReason(task: DeliveryGuardTask, probe: DeliveryProbe, priorWork: PriorWorkProbe = async () => null): Promise<string | null> {
  const branch = task.deliveryBranch?.trim();
  if (!branch) return null;
  const commit = task.deliveryCommit?.trim();
  if (!commit) return priorWorkMissingReason(task, priorWork);
  let facts: DeliveryFacts;
  try { facts = await probe(task.projectId, branch, commit); }
  catch (err) {
    console.warn("[review] delivery probe failed for", branch, err);
    return null;
  }
  if (facts.commitInMain === true) {
    return facts.outsideMain
      ? `${PREFIX}: sul ramo \`${branch}\` c'è anche il commit ${facts.outsideMain.slice(0, 12)}, che non è su main`
      : null;
  }
  if (facts.branchOnOrigin === false) return `${PREFIX}: il ramo di consegna \`${branch}\` non esiste su origin`;
  if (facts.commitInBranch === false && facts.commitInMain === false) {
    return `${PREFIX}: il commit consegnato ${commit.slice(0, 12)} non è contenuto né nel ramo \`${branch}\` né in main`;
  }
  return null;
}

export interface ApproveRefusal { error: string; code: string }

/**
 * The approve's whole guard, for a card in review that names a delivery branch. A branch with no
 * commit ever captured for it (the periodic backfill has not run yet) is captured NOW instead of
 * waiting for the next pass (e73d7a2d, 16/11): `capture` returns the card read again after a
 * capture, or `null` when git could not say ANYTHING about the branch (no worktree, branch pruned),
 * which is not accountable, so the approve must not guess. Then `deliveryMissingReason` decides.
 */
export async function approveDeliveryGuard<T extends DeliveryGuardTask>(
  task: T,
  capture: () => Promise<T | null>,
  probe: DeliveryProbe,
  priorWork: PriorWorkProbe,
): Promise<{ task: T; refusal: ApproveRefusal | null }> {
  let cur = task;
  if (!cur.deliveryCommit) {
    let captured: T | null = null;
    try { captured = await capture(); } catch { captured = null; }
    if (!captured) {
      return { task: cur, refusal: {
        error: "this card's branch could not be read (no worktree, no branch to ask git): capture it again, or approve with `superseded` if the branch is to be discarded",
        code: "delivery_commit_missing",
      } };
    }
    cur = captured;
  }
  const missing = await deliveryMissingReason(cur, probe, priorWork);
  return { task: cur, refusal: missing ? { error: missing, code: DELIVERY_MISSING_CODE } : null };
}

const probeGit: GitRunner = (cwd, args) =>
  runGit(cwd, args, { timeoutMs: SPAWN_TIMEOUT.commit, env: { GIT_TERMINAL_PROMPT: "0" } });

/**
 * The real probe: `ls-remote` for the branch (exit 2 = definitely absent),
 * then `merge-base --is-ancestor` of the commit against `origin/main` (or
 * local `main`) and the branch (origin's, else the local one).
 */
export function createGitDeliveryProbe(
  repoPathOf: (projectId: string) => string | null | undefined,
  run: GitRunner = probeGit,
  mainRef = "main",
  call: GitCall = spawnCapped,
): DeliveryProbe {
  return async (projectId, branch, commit) => {
    const unknown: DeliveryFacts = { branchOnOrigin: null, commitInBranch: null, commitInMain: null };
    const repo = repoPathOf(projectId);
    if (!repo || !isPlainBranchName(branch) || !/^[0-9a-f]{7,64}$/i.test(commit)) return unknown;
    const remote = await run(repo, ["ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${branch}`]);
    const branchOnOrigin = remote.code === 0 ? true : remote.code === 2 ? false : null;
    const known = await run(repo, ["cat-file", "-e", `${commit}^{commit}`]);
    if (known.code !== 0) {
      await run(repo, ["fetch", "--no-tags", "origin", mainRef, ...(branchOnOrigin ? [`refs/heads/${branch}:refs/remotes/origin/${branch}`] : [])]);
    }
    const contains = async (refs: string[]): Promise<boolean | null> => {
      for (const ref of refs) {
        const exists = await run(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
        if (exists.code !== 0) continue;
        const r = await run(repo, ["merge-base", "--is-ancestor", commit, ref]);
        if (r.code === 0) return true;
        if (r.code === 1) return false;
        return null;
      }
      return null;
    };
    const commitInMain = await contains([`refs/remotes/origin/${mainRef}`, `refs/heads/${mainRef}`]);
    const commitInBranch = await contains([`refs/remotes/origin/${branch}`, `refs/heads/${branch}`]);
    if (commitInMain !== true) return { branchOnOrigin, commitInBranch, commitInMain };
    // A stale main would call a later merge of the branch "outside".
    await run(repo, ["fetch", "--no-tags", "origin", mainRef]);
    const tracked = await run(repo, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${mainRef}`]);
    const outside = await commitOutsideMain(call, repo, branch, commit, tracked.code === 0 ? `refs/remotes/origin/${mainRef}` : `refs/heads/${mainRef}`);
    return { branchOnOrigin, commitInBranch, commitInMain, ...(outside ? { outsideMain: outside } : {}) };
  };
}

/** A pull request of one of the card's branches, as GitHub lists it. */
export interface BranchPull {
  number: number;
  /** `open` or `closed`; a merged one is `closed` with `merged` true. */
  state: string;
  merged: boolean;
  headSha: string | null;
}

/** Every pull request (any state) whose head is `branch` in `repo` (owner/name). `null` = GitHub could not tell. */
export type PullsOfBranch = (cwd: string, repo: string, branch: string) => Promise<BranchPull[] | null>;

const PULLS_LIMIT = 30;

/** The REST list of a branch's pull requests, open and closed. */
export const ghPullsOfBranch: PullsOfBranch = async (cwd, repo, branch) => {
  const owner = repo.split("/")[0];
  const r = await spawnCapped(["gh", "api", `repos/${repo}/pulls?state=all&per_page=${PULLS_LIMIT}&head=${encodeURIComponent(`${owner}:${branch}`)}`], cwd);
  if (r.code !== 0) return null;
  try {
    const rows = JSON.parse(r.out) as Array<{ number: number; state: string; merged_at?: string | null; head?: { sha?: string } }>;
    if (!Array.isArray(rows)) return null;
    return rows.map((p) => ({ number: p.number, state: p.state, merged: Boolean(p.merged_at), headSha: p.head?.sha ?? null }));
  } catch { return null; }
};

/**
 * The real prior-work probe. A place counts as code the card delivered and main lacks when ALL of:
 * - git can resolve it (an earlier branch, on origin or here; `prior_commit`; the head of a pull
 *   request of one of the card's branches, fetched from `refs/pull/N/head` when needed);
 * - it has commits main does not contain (`rev-list --count main..place` > 0);
 * - main does not already hold the same content for every file it touched (a squash land leaves
 *   the branch's commits "ahead" while the work IS on main);
 * - no MERGED pull request of that branch carries it.
 * Anything git or GitHub cannot answer is skipped: only a definite trace refuses.
 */
export function createGitPriorWorkProbe(
  repoPathOf: (projectId: string) => string | null | undefined,
  run: GitRunner = probeGit,
  pullsOf: PullsOfBranch = ghPullsOfBranch,
  mainRef = "main",
): PriorWorkProbe {
  return async (projectId, card) => {
    const repo = repoPathOf(projectId);
    if (!repo) return null;
    await run(repo, ["fetch", "--no-tags", "origin", `refs/heads/${mainRef}:refs/remotes/origin/${mainRef}`]);
    let main: string | null = null;
    for (const ref of [`refs/remotes/origin/${mainRef}`, `refs/heads/${mainRef}`]) {
      if ((await run(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).code === 0) { main = ref; break; }
    }
    if (!main) return null;

    const slugOut = await run(repo, ["config", "--get", "remote.origin.url"]);
    const slug = slugOut.code === 0 ? repoFromRemote(slugOut.stdout) : null;
    const pullsCache = new Map<string, BranchPull[] | null>();
    const pulls = async (branch: string): Promise<BranchPull[] | null> => {
      if (!slug || !isPlainBranchName(branch)) return null;
      if (!pullsCache.has(branch)) {
        let got: BranchPull[] | null = null;
        try { got = await pullsOf(repo, slug, branch); } catch { got = null; }
        pullsCache.set(branch, got);
      }
      return pullsCache.get(branch) ?? null;
    };
    const isAncestor = async (sha: string, of: string) => (await run(repo, ["merge-base", "--is-ancestor", sha, of])).code === 0;
    const carriedByMergedPull = async (branch: string | null, sha: string): Promise<boolean> => {
      if (!branch) return false;
      for (const p of (await pulls(branch)) ?? []) {
        if (p.merged && p.headSha && (p.headSha === sha || (await isAncestor(sha, p.headSha)))) return true;
      }
      return false;
    };
    /** Commits of `ref` main lacks, when main does not already hold their content; `null` = none or unknown. */
    const aheadOfMain = async (ref: string): Promise<number | null> => {
      const count = await run(repo, ["rev-list", "--count", `${main}..${ref}`]);
      const n = count.code === 0 ? Number(count.stdout.trim()) : NaN;
      if (!Number.isFinite(n) || n <= 0) return null;
      const base = await run(repo, ["merge-base", main!, ref]);
      if (base.code !== 0) return null;
      const touched = await run(repo, ["diff", "--name-only", base.stdout.trim(), ref]);
      if (touched.code !== 0) return null;
      const files = touched.stdout.split("\n").map((f) => f.trim()).filter(Boolean);
      if (files.length === 0) return null;
      const same = await run(repo, ["diff", "--quiet", main!, ref, "--", ...files]);
      if (same.code === 0) return null;
      return same.code === 1 ? n : null;
    };
    const resolve = async (ref: string) => (await run(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).code === 0;

    // 1. The card's earlier branches.
    for (const branch of card.earlierBranches) {
      if (!isPlainBranchName(branch)) continue;
      const remote = await run(repo, ["ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${branch}`]);
      if (remote.code === 0) await run(repo, ["fetch", "--no-tags", "origin", `refs/heads/${branch}:refs/remotes/origin/${branch}`]);
      for (const ref of [`refs/remotes/origin/${branch}`, `refs/heads/${branch}`]) {
        if (!(await resolve(ref))) continue;
        const n = await aheadOfMain(ref);
        if (n == null) break;
        const tip = (await run(repo, ["rev-parse", ref])).stdout.trim();
        if (await carriedByMergedPull(branch, tip)) break;
        return { where: `il ramo precedente \`${branch}\` (${n} commit sopra main)` };
      }
    }

    // 2. The tip a reject sent back.
    const prior = card.priorCommit;
    if (prior && /^[0-9a-f]{7,64}$/i.test(prior) && (await resolve(prior))) {
      const n = await aheadOfMain(prior);
      let carried = false;
      for (const b of card.earlierBranches) if (await carriedByMergedPull(b, prior)) { carried = true; break; }
      if (n != null && !carried) {
        const home = card.earlierBranches[0];
        return { where: `il commit ${prior.slice(0, 12)} consegnato in precedenza${home ? ` (ramo \`${home}\`)` : ""}` };
      }
    }

    // 3. Pull requests of any branch of the card, open or closed, that were never merged.
    for (const branch of [card.deliveryBranch, ...card.earlierBranches]) {
      for (const p of (await pulls(branch)) ?? []) {
        if (p.merged || !p.headSha || !/^[0-9a-f]{40}$/i.test(p.headSha)) continue;
        if (!(await resolve(p.headSha))) await run(repo, ["fetch", "--no-tags", "origin", `refs/pull/${p.number}/head`]);
        if (!(await resolve(p.headSha))) continue;
        const n = await aheadOfMain(p.headSha);
        if (n == null) continue;
        return { where: `la PR #${p.number} del ramo \`${branch}\` (${p.state === "open" ? "aperta" : "chiusa senza merge"}, ${n} commit non su main)` };
      }
    }
    return null;
  };
}
