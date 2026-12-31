/**
 * LAND A CARD BY LETTING GITHUB MERGE THE PULL REQUEST THAT ALREADY TESTED IT.
 *
 * WHY IT EXISTS. The programmatic land used to merge the card's branch into the
 * LOCAL main and push that merge commit straight to origin. That push is a
 * GitHub Actions `push` event, and its tree was never measured by a `pull_request`
 * run, so `tree-verdict` (scripts/ci-changes.ts, the `changes` job of
 * .github/workflows/ci.yml) cannot recognize it and main reruns the whole CI.
 * Measured on topics-app: 14 of 24 `main` runs came from a land or a direct push
 * with no pull_request run behind them.
 *
 * By the time a card is allowed to land, `ci-evidence.ts` has already opened (or
 * reused) a draft pull request for this branch and waited for its CI to go
 * green, which leaves the tree-verdict annotation on that pull_request run. So
 * instead of merging locally, this module reuses that same pull request: makes
 * it ready, turns on GitHub's own auto-merge with a MERGE COMMIT (never squash
 * or rebase, since only a merge commit's tree matches the one the pull_request
 * run already tested), waits for GitHub to actually merge it, and then fast
 * forwards local main onto the commit GitHub produced.
 *
 * `{ status: "head-differs" }` is not a failure either: the pull request's head
 * is not the commit the caller wants merged (realign commits only the local
 * branch has, or a measured sha that moved), so GitHub would merge the wrong
 * tree or never merge it. The caller falls back to the local merge.
 *
 * `{ status: "main-ahead" }` is not a failure either: local main holds commits
 * origin does not have yet (a land not pushed), so GitHub's merge commit could
 * not be fast forwarded here and the two mains would diverge. The caller falls
 * back to the local merge, which publishes both together.
 *
 * Checks still running when the land looks: it does not wait for them
 * (`waiting-ci`), auto-merge stays on and GitHub merges at the verdict. Checks
 * already concluded: it waits only the time of a merge.
 *
 * On a timeout the module turns GitHub's auto-merge back off, so the pull
 * request cannot merge later behind a land that already reported failure.
 *
 * `{ status: "no-pr" }` is not a failure: a branch with no open pull request
 * (ci-evidence never ran for it, or it was closed already) falls back to the
 * caller's own local-merge-and-push path, which this module never replaces.
 */
import { runGit } from "../../scripts/lib/git/run-git";
import type { GithubPort, QueuedPullRequest } from "./ci-evidence";
import { otherBaseReason } from "./card-pull-request";
import { QUEUE_UNKNOWN_REASON } from "./merge-queue";
import { classifyMergeGroup, groupRedReport } from "./merge-group-verdict";

export { MERGE_GROUP_RED_INSTRUCTION } from "./merge-group-verdict";

export type LandViaPrResult =
  /** `baseMoved` is set when the first parent of GitHub's merge commit is not the origin/main read at enable time: the tree is not the tested one. */
  | { status: "merged"; commit: string; baseMoved?: { expected: string; actual: string } }
  | { status: "no-pr" }
  /** The pull request exists but its head is not the commit the caller means to land: GitHub would merge something else. */
  | { status: "head-differs"; prHead: string | null; expected: string }
  /** Local main has commits origin lacks: GitHub's merge commit would not fast forward onto it. */
  | { status: "main-ahead" }
  /** The pull request's base is not the current origin/main: GitHub would merge onto another base, a tree nobody tested. */
  | { status: "base-differs"; prBase: string | null; originMain: string }
  /** The pull request's checks are still running: auto-merge stays on, GitHub merges at the verdict and a later land finds it merged. The land queue is not held. */
  | { status: "waiting-ci"; pr: number }
  /** The pull request's CI concluded and is not green (a red, a cancel, or no checks at all): nothing merges, not even locally. */
  | { status: "ci-not-green"; pr: number }
  /** Merge queue on: the pull request is in GitHub's queue (or armed to enter it at green). The card waits; a later land finds it merged. */
  | { status: "queued"; pr: number; /** Set when this land put back in the queue a pull request the queue had thrown out: `attempt` of `max` for this head. */ requeued?: { attempt: number; max: number; why?: string } }
  /** Nothing ever read about the merge queue (GitHub not answering): no local merge, no push, the card waits and the land retries. */
  | { status: "queue-unknown"; reason: string }
  /**
   * `noLocalMerge`: the merge queue guards main, so a local merge could never be published: the caller must stop, not fall back.
   * `ownRed`: the queue threw the pull request out for a red job of the card's own (`reason` names it, with its log): the agent fixes it.
   */
  | { status: "failed"; reason: string; noLocalMerge?: true; ownRed?: true; /** GitHub says the pull request cannot merge into main: the branch has to be redone on main, the caller names the files. */ conflict?: true };

export type FastForwardMain = (cwd: string, commit: string) => Promise<{ ok: true } | { ok: false; reason: string }>;

/** True when local HEAD is already contained in origin/main (after a fetch), so a merge GitHub makes there fast forwards here. */
export type MainIsBehindOrigin = (cwd: string) => Promise<{ ok: true; behind: boolean; originMain: string } | { ok: false; reason: string }>;

/** Brings the merged pull request's commits into the checkout: `origin/main` and the PR's head ref. */
export type FetchMerged = (cwd: string, pr: number) => Promise<{ ok: true } | { ok: false; reason: string }>;

export type LandViaPrDeps = {
  fetchMerged?: FetchMerged;
  mainIsBehindOrigin?: MainIsBehindOrigin;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  deadlineMs?: number;
  fastForwardMain?: FastForwardMain;
  /** First parent of a commit, to compare it with the base read at enable time. Default: git. */
  firstParent?: (cwd: string, commit: string) => Promise<string | null>;
};

const DEFAULT_POLL_MS = 15_000;
// Checks already concluded: GitHub merges within seconds, so two minutes is a refusal, not a wait.
const DEFAULT_DEADLINE_MS = 2 * 60_000;
const GIT_TIMEOUT_MS = 30_000;

const realMainIsBehindOrigin: MainIsBehindOrigin = async (cwd) => {
  const fetch = await runGit(cwd, ["fetch", "origin", "main"], { timeoutMs: GIT_TIMEOUT_MS });
  if (fetch.code !== 0) return { ok: false, reason: `git fetch origin main exited ${fetch.code}: ${fetch.stderr.trim().slice(0, 300)}` };
  const ancestor = await runGit(cwd, ["merge-base", "--is-ancestor", "HEAD", "origin/main"], { timeoutMs: GIT_TIMEOUT_MS });
  // 0 = ancestor, 1 = not; anything else is git failing to answer.
  if (ancestor.code === 0 || ancestor.code === 1) {
    const tip = await runGit(cwd, ["rev-parse", "origin/main"], { timeoutMs: GIT_TIMEOUT_MS });
    if (tip.code !== 0) return { ok: false, reason: `git rev-parse origin/main exited ${tip.code}: ${tip.stderr.trim().slice(0, 300)}` };
    return { ok: true, behind: ancestor.code === 0, originMain: tip.stdout.trim() };
  }
  return { ok: false, reason: `git merge-base --is-ancestor exited ${ancestor.code}: ${ancestor.stderr.trim().slice(0, 300)}` };
};

const realFetchMerged: FetchMerged = async (cwd, pr) => {
  const r = await runGit(cwd, ["fetch", "origin", "main", `refs/pull/${pr}/head`], { timeoutMs: GIT_TIMEOUT_MS });
  return r.code === 0 ? { ok: true } : { ok: false, reason: `git fetch origin main pull/${pr}/head exited ${r.code}: ${r.stderr.trim().slice(0, 300)}` };
};

const realFirstParent = async (cwd: string, commit: string): Promise<string | null> => {
  const r = await runGit(cwd, ["rev-parse", `${commit}^1`], { timeoutMs: GIT_TIMEOUT_MS });
  return r.code === 0 ? r.stdout.trim() : null;
};

/** gh missing (exit 127) or not logged in: there is no pull request path on this machine, only the local merge. */
const GH_UNAVAILABLE = /exited 127\b|ENOENT|not found|gh auth login|not logged in|authenticat/i;

/** Real git fetch + fast-forward of local main onto the commit GitHub produced. */
const realFastForwardMain: FastForwardMain = async (cwd, commit) => {
  const fetch = await runGit(cwd, ["fetch", "origin", "main"], { timeoutMs: GIT_TIMEOUT_MS });
  if (fetch.code !== 0) return { ok: false, reason: `git fetch origin main exited ${fetch.code}: ${fetch.stderr.trim().slice(0, 300)}` };
  const ff = await runGit(cwd, ["merge", "--ff-only", commit], { timeoutMs: GIT_TIMEOUT_MS });
  if (ff.code !== 0) return { ok: false, reason: `git merge --ff-only ${commit} exited ${ff.code}: ${ff.stderr.trim().slice(0, 300)}` };
  return { ok: true };
};

/**
 * Reuses the branch's open pull request to land it through GitHub's own
 * auto-merge, then fast-forwards local main onto the resulting commit.
 *
 * `cwd` is the local checkout that must end up on that commit (the land's
 * worktree, parked on main): the caller is responsible for it being clean and
 * on main before calling this, exactly as it was before calling the old
 * local-merge path.
 */
export async function landViaPullRequest(
  input: { cwd: string; branch: string; mergeMessage: string; expectedHead: string },
  port: GithubPort,
  deps: LandViaPrDeps = {},
): Promise<LandViaPrResult> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const pollMs = deps.pollMs ?? DEFAULT_POLL_MS;
  const deadlineMs = deps.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const fastForwardMain = deps.fastForwardMain ?? realFastForwardMain;
  const mainIsBehindOrigin = deps.mainIsBehindOrigin ?? realMainIsBehindOrigin;
  deps = { ...deps, firstParent: deps.firstParent ?? realFirstParent };

  // A checkout whose origin is not a GitHub repo (or has none at all, e.g. a
  // test fixture) has nothing to reuse: the caller's local merge is the only path.
  const repoGot = await port.repo(input.cwd);
  if (!repoGot.ok) return { status: "no-pr" };
  const repo = repoGot.value;

  // Behind a merge queue main cannot be pushed and GitHub chooses base and method:
  // none of the checks below (head, base, local main ahead) apply, and there is no local fallback.
  const mode = port.mergeQueue ? await port.mergeQueue(input.cwd, repo).catch(() => "unknown" as const) : "off";
  // Unknown is never off: the old path would merge locally and push a main the ruleset may refuse.
  if (mode === "unknown") return { status: "queue-unknown", reason: QUEUE_UNKNOWN_REASON };
  if (mode === "on") {
    const queued = await landThroughQueue(input, port, repo, fastForwardMain, deps.fetchMerged ?? realFetchMerged);
    return queued.status === "failed" ? { ...queued, noLocalMerge: true } : queued;
  }

  const open = await port.openPullRequest(input.cwd, repo, input.branch);
  if (!open.ok && GH_UNAVAILABLE.test(open.error)) return { status: "no-pr" };
  if (!open.ok) return { status: "failed", reason: `cannot look up the pull request of ${input.branch}: ${open.error}` };
  if (!open.value) return { status: "no-pr" };
  const pr = open.value.number;

  // Auto-merge may already be on (an earlier attempt, or an enable gh was killed
  // after): every "failed" exit after the lookup turns it off, or the pull request merges behind a land declared failed.
  const failOff = async (reason: string): Promise<LandViaPrResult> => {
    const off = await port.disableAutoMerge(input.cwd, repo, pr);
    return { status: "failed", reason: `${reason}, ${off.ok ? "auto-merge turned off" : `and auto-merge could not be turned off: ${off.error}`}` };
  };

  // GitHub merges the pull request's head, whatever the caller holds locally
  // (a realign commit, a newer pinned measurement): merge only that exact commit.
  if (open.value.headRefOid !== input.expectedHead) {
    return { status: "head-differs", prHead: open.value.headRefOid ?? null, expected: input.expectedHead };
  }

  const state = await port.pullRequestState(input.cwd, repo, pr);
  if (!state.ok) return failOff(`cannot read pull request #${pr}: ${state.error}`);

  // Already merged (a previous attempt enabled auto-merge and GitHub acted on
  // it before this land got to re-check): land what is already there.
  if (state.value.merged) {
    if (!state.value.mergeCommit) return { status: "failed", reason: `pull request #${pr} is merged but GitHub reports no merge commit` };
    return fastForwardAndReport(input.cwd, state.value.mergeCommit, fastForwardMain);
  }

  // Past this point GitHub merges on origin, which cannot be taken back: make
  // sure local main can follow it with a fast forward before asking.
  const behind = await mainIsBehindOrigin(input.cwd);
  if (!behind.ok) return failOff(behind.reason);
  if (!behind.behind) return { status: "main-ahead" };
  // Two lands in a row: the pull request was tested on a base origin/main has
  // since left, so GitHub would merge onto a new base and the tree would not be
  // the one measured (main would rerun the CI). Only the current base is safe.
  if (open.value.baseRefOid !== behind.originMain) {
    return { status: "base-differs", prBase: open.value.baseRefOid ?? null, originMain: behind.originMain };
  }

  if (state.value.isDraft) {
    const ready = await port.markReady(input.cwd, repo, pr);
    if (!ready.ok) return { status: "failed", reason: `cannot take pull request #${pr} out of draft: ${ready.error}` };
  }

  // Auto-merge is armed only on a green CI. Without required checks on the base, GitHub (and gh) merge an
  // armed pull request at once, red or pending: that is how #2574 landed on a red check (06/12).
  if (state.value.checksPending) return { status: "waiting-ci", pr };
  if (state.value.checksGreen !== true) return { status: "ci-not-green", pr };

  const auto = await port.enableAutoMerge(input.cwd, repo, pr, input.mergeMessage);
  if (!auto.ok) return failOff(`cannot enable auto-merge on pull request #${pr}: ${auto.error}`);

  const reportMerged = async (mergeCommit: string | null): Promise<LandViaPrResult> => {
    if (!mergeCommit) return { status: "failed", reason: `pull request #${pr} is merged but GitHub reports no merge commit` };
    const ff = await fastForwardAndReport(input.cwd, mergeCommit, fastForwardMain);
    if (ff.status !== "merged") return ff;
    // The base moved while GitHub waited for the CI: the merge landed on a tree nobody tested.
    const parent = await deps.firstParent?.(input.cwd, mergeCommit);
    if (parent && parent !== behind.originMain) return { status: "merged", commit: mergeCommit, baseMoved: { expected: behind.originMain, actual: parent } };
    return ff;
  };

  const deadline = now() + deadlineMs;
  while (true) {
    const poll = await port.pullRequestState(input.cwd, repo, pr);
    if (!poll.ok) return failOff(`cannot poll pull request #${pr}: ${poll.error}`);
    if (poll.value.merged) return reportMerged(poll.value.mergeCommit);
    // Running checks are the CI's time, not the land queue's: leave auto-merge on and let go.
    if (poll.value.checksPending) return { status: "waiting-ci", pr };
    if (now() >= deadline) {
      const minutes = Math.round(deadlineMs / 60_000);
      const off = await port.disableAutoMerge(input.cwd, repo, pr);
      // GitHub may have merged between the last poll and now: that is a land, not a failure.
      const last = await port.pullRequestState(input.cwd, repo, pr);
      if (last.ok && last.value.merged) return reportMerged(last.value.mergeCommit);
      const tail = off.ok ? "auto-merge turned off" : `and auto-merge could not be turned off: ${off.error}`;
      return { status: "failed", reason: `pull request #${pr} did not merge within ${minutes} min of auto-merge, ${tail}` };
    }
    await sleep(pollMs);
  }
}

async function fastForwardAndReport(cwd: string, commit: string, fastForwardMain: FastForwardMain): Promise<LandViaPrResult> {
  const ff = await fastForwardMain(cwd, commit);
  if (!ff.ok) return { status: "failed", reason: ff.reason };
  return { status: "merged", commit };
}

/**
 * The land with GitHub's merge queue on `main`: publish the exact commit on the
 * card's branch, open (or reuse) its pull request, put it in the queue, and
 * report `queued`. Main is never pushed from here. Once GitHub merged it, a
 * later call fast-forwards local main onto the queue's commit and reports `merged`.
 *
 * Every decision reads the branch's latest pull request from GitHub, never a
 * memory of this process: after a restart a pull request the queue already
 * merged is recognized (no second pull request with work already on main), and
 * one the queue threw out goes back in only when its own head is green and
 * mergeable and its merge group went red on the runners only, at most twice per head
 * (`requeueDequeued`); otherwise it is a failed land.
 */
export async function landThroughQueue(
  input: { cwd: string; branch: string; mergeMessage: string; expectedHead: string },
  port: GithubPort,
  repo: string,
  fastForwardMain: FastForwardMain,
  fetchMerged: FetchMerged = realFetchMerged,
): Promise<LandViaPrResult> {
  if (!port.queueState) return { status: "failed", reason: "cannot read the merge queue state of the pull request" };
  const got = await port.queueState(input.cwd, repo, input.branch);
  if (!got.ok) return { status: "queue-unknown", reason: `stato della PR di ${input.branch} illeggibile su GitHub (${got.error.slice(0, 200)}): il land riprova al giro successivo` };
  const last = got.value;
  const isCard = last?.headRefOid === input.expectedHead;
  // Another base is not the board's merge: "conflicting" would mean with that base, and MERGED would not be on main.
  if (last && last.intoDefault === false && last.state !== "CLOSED") {
    return { status: "failed", reason: otherBaseReason(last.number, last.base, last.state === "MERGED") };
  }

  if (last?.state === "MERGED") {
    let contained = isCard;
    if (!contained) {
      // The queue's squash commit and the PR's head may never have reached this
      // checkout: without them the ancestry check fails and the card waits forever.
      const got = await fetchMerged(input.cwd, last.number);
      if (!got.ok) return { status: "queue-unknown", reason: `PR #${last.number} unita ma il fetch da origin non riesce (${got.reason.slice(0, 160)}): il land riprova al giro successivo` };
      // A squash commit does not have the card's commits as ancestors: the PR's head does.
      for (const tip of [last.headRefOid, last.mergeCommit]) {
        if (!tip || contained) continue;
        const c = await port.contains(input.cwd, input.expectedHead, tip);
        if (!c.ok) return { status: "queue-unknown", reason: `non riesco a dire se la PR #${last.number} unita contiene ${input.expectedHead.slice(0, 9)}: il land riprova al giro successivo` };
        contained = c.value;
      }
      // Not contained: the card holds commits made after the merge. They fall
      // through to a new pull request as new work, never reported as landed.
    }
    if (contained) {
      if (last.intoDefault !== true) return unknownBase(last.number);
      if (!last.mergeCommit) return { status: "failed", reason: `pull request #${last.number} is merged but GitHub reports no merge commit` };
      return fastForwardAndReport(input.cwd, last.mergeCommit, fastForwardMain);
    }
  }
  if (last?.state === "CLOSED" && isCard) {
    return { status: "failed", reason: `la PR #${last.number} è stata chiusa senza unione mentre era in coda: niente land` };
  }
  const open = last?.state === "OPEN" ? last : null;
  if (open?.armed) return (await conflictingFailure(input.cwd, port, repo, open.number)) ?? { status: "queued", pr: open.number };
  if (open?.dequeued && isCard) return requeueDequeued(input, port, repo, open);

  // Publish exactly the commit the land means (a realign, a pinned sha) before GitHub sees the branch.
  const remote = open?.headRefOid ?? null;
  if (remote !== input.expectedHead) {
    const lease = remote ?? (await port.remoteHead(input.cwd, input.branch).then((r) => (r.ok ? r.value : null)));
    const pushed = await port.push(input.cwd, input.expectedHead, input.branch, lease ?? undefined);
    if (!pushed.ok) return { status: "failed", reason: `cannot publish ${input.branch} for the merge queue: ${pushed.error}` };
    if (pushed.value === "non-fast-forward") return { status: "failed", reason: `${input.branch} on origin moved under the land: not published, not enqueued` };
  }
  let pr = open?.number;
  if (!pr) {
    const made = await port.draftPullRequest(input.cwd, repo, input.branch, input.mergeMessage, "Land del board Topics attraverso la merge queue.");
    if (!made.ok) return { status: "failed", reason: `cannot open the pull request of ${input.branch}: ${made.error}` };
    pr = made.value.number;
  }

  const state = await port.pullRequestState(input.cwd, repo, pr);
  if (!state.ok) return { status: "failed", reason: `cannot read pull request #${pr}: ${state.error}` };
  if (state.value.merged) {
    // A pull request the land opened targets the default branch; a found one must have said so.
    if (open && open.intoDefault !== true) return unknownBase(pr);
    if (!state.value.mergeCommit) return { status: "failed", reason: `pull request #${pr} is merged but GitHub reports no merge commit` };
    return fastForwardAndReport(input.cwd, state.value.mergeCommit, fastForwardMain);
  }
  // The same rule as without a queue: never arm a pull request whose own CI concluded red.
  if (!state.value.checksPending && state.value.checksGreen === false && remote === input.expectedHead) {
    return { status: "ci-not-green", pr };
  }
  if (state.value.isDraft) {
    const ready = await port.markReady(input.cwd, repo, pr);
    if (!ready.ok) return { status: "failed", reason: `cannot take pull request #${pr} out of draft: ${ready.error}` };
  }
  // GitHub accepts auto-merge on a conflicting pull request and then never queues it: say it now, not never.
  const conflicting = await conflictingFailure(input.cwd, port, repo, pr);
  if (conflicting) return conflicting;
  const auto = await port.enableAutoMerge(input.cwd, repo, pr, input.mergeMessage, { queue: true });
  if (!auto.ok) return { status: "failed", reason: `cannot put pull request #${pr} in the merge queue: ${auto.error}` };
  return { status: "queued", pr };
}

/** Merged, but the answer did not say into which base: it is not proof the work is on main. */
function unknownBase(pr: number): LandViaPrResult {
  return { status: "queue-unknown", reason: `PR #${pr} unita, ma GitHub non ha detto se la base è il ramo principale: il land riprova al giro successivo` };
}

/** A pull request GitHub reports CONFLICTING with main is a failed land for its agent, never a wait. Unreadable or UNKNOWN: no verdict here. */
async function conflictingFailure(cwd: string, port: GithubPort, repo: string, pr: number): Promise<LandViaPrResult | null> {
  if (!port.requeueState) return null;
  const got = await port.requeueState(cwd, repo, pr).catch(() => null);
  if (!got || !got.ok || got.value.mergeable !== "CONFLICTING") return null;
  return { status: "failed", reason: `la PR #${pr} è in conflitto con main (GitHub: CONFLICTING): non entra in coda`, noLocalMerge: true, conflict: true };
}

/** Re-enqueues allowed for the same head: past this the queue's red is taken as the verdict. */
export const MAX_REQUEUES_PER_HEAD = 1;

/** The card's note when the land put its pull request back in the merge queue. */
export function requeueNote(pr: number, requeued: { attempt: number; max: number; why?: string }): string {
  const runners = requeued.why ? `, e il gruppo era rosso solo per i runner (${requeued.why})` : "";
  return `La PR #${pr} è uscita dalla merge queue senza essere unita, ma è unibile, nessun controllo obbligatorio è rosso sulla sua testa${runners}: rimessa in coda (una sola volta per questa testa: se esce di nuovo il land fallisce).`;
}

/**
 * The queue threw the card's pull request out without merging it. A merge group
 * can go red on the runners and not on the card (#4327 and #4218: a Setup Node that
 * hung): the pull request goes back in the queue, at most MAX_REQUEUES_PER_HEAD
 * times for the same head, only when it is MERGEABLE, no required check is red on
 * its own head AND every failed job of its latest `merge_group` run is the runners'
 * (`classifyMergeGroup`). A green head says nothing: #4143 was red on its own
 * `check:demo` in the group with a green head. A job red on a gate or a test is the
 * card's: the land fails with that job, step and log tail, and the card goes back to
 * its agent (`ownRed`). Beyond the limit, or with a red on the head, or a group
 * nobody can read, the land fails as before. The count is GitHub's timeline
 * (`dequeues`), so a restart neither forgets nor resets it.
 */
async function requeueDequeued(
  input: { cwd: string; expectedHead: string },
  port: GithubPort,
  repo: string,
  open: QueuedPullRequest,
): Promise<LandViaPrResult> {
  const pr = open.number;
  const fail = (why: string): LandViaPrResult => ({ status: "failed", reason: `la PR #${pr} è uscita dalla merge queue senza essere unita (${why}): niente land` });
  const dequeues = Math.max(1, open.dequeues ?? 1);
  if (dequeues > MAX_REQUEUES_PER_HEAD) return fail(`${dequeues} uscite per la stessa testa, già rimessa in coda una volta`);
  if (!port.requeueState || !port.enqueuePullRequest || !port.mergeGroupRun) return fail("gruppo rosso o tolta a mano");
  const got = await port.requeueState(input.cwd, repo, pr);
  if (!got.ok) return { status: "queue-unknown", reason: `PR #${pr} uscita dalla merge queue, stato illeggibile su GitHub (${got.error.slice(0, 160)}): il land riprova al giro successivo` };
  const state = got.value;
  if (state.headRefOid !== input.expectedHead) return fail(`la testa è ora ${String(state.headRefOid).slice(0, 9)}, non ${input.expectedHead.slice(0, 9)}`);
  if (state.requiredRed.length) return fail(`controlli obbligatori rossi sulla testa: ${state.requiredRed.slice(0, 5).join(", ")}`);
  // GitHub computes mergeability lazily: UNKNOWN is not an answer yet, the next land asks again.
  if (state.mergeable === "UNKNOWN") return { status: "queue-unknown", reason: `PR #${pr} uscita dalla merge queue, GitHub sta ancora calcolando se è unibile: il land riprova al giro successivo` };
  if (state.mergeable !== "MERGEABLE") return fail(`non unibile: ${state.mergeable}`);
  const group = await port.mergeGroupRun(input.cwd, repo, pr);
  if (!group.ok) return { status: "queue-unknown", reason: `PR #${pr} uscita dalla merge queue, job del gruppo illeggibili su GitHub (${group.error.slice(0, 160)}): il land riprova al giro successivo` };
  // No readable group (out of the runs window, or the PR was taken out by hand): the head is MERGEABLE
  // and green, so the queue gets it back rather than the card spinning (21/12, card bab67915).
  const verdict: ReturnType<typeof classifyMergeGroup> = group.value ? classifyMergeGroup(group.value.jobs) : { kind: "infra" as const, why: "nessun gruppo merge_group leggibile" };
  if (verdict.kind === "unknown") return fail(verdict.why);
  if (verdict.kind === "own" && group.value) {
    const first = verdict.failed[0]!.job;
    const tail = port.jobLogTail ? await port.jobLogTail(input.cwd, repo, first.id) : null;
    return { status: "failed", reason: groupRedReport(pr, group.value, verdict.failed, tail?.ok ? tail.value : null), ownRed: true };
  }
  const enqueued = await port.enqueuePullRequest(input.cwd, state.id, input.expectedHead);
  if (!enqueued.ok) return fail(`rimessa in coda rifiutata da GitHub: ${enqueued.error.slice(0, 200)}`);
  return { status: "queued", pr, requeued: { attempt: dequeues, max: MAX_REQUEUES_PER_HEAD, why: verdict.kind === "infra" ? verdict.why : undefined } };
}
