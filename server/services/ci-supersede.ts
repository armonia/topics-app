import type { Got, GithubPort, GithubRun, PullRequestRef } from "./ci-evidence";

/** The tag `awaitCiEvidence` puts in the title of the draft it opens: the only link from a pull request back to its card. */
export const cardTag = (taskId: string): string => `(card ${taskId.slice(0, 8)})`;

/**
 * The card's own open pull request already measuring this exact commit, if any.
 *
 * A node plants a NEW worktree (so a new branch name) on every delivery, even
 * when the delivered commit is bit-identical to the one just delivered - the
 * same commit came back on three different branches in one day (KANBAN
 * 62be09ff, 28/11/2026), and each round pushed it to its own branch, opened a
 * second draft and closed the first one mid-run, throwing away a run already
 * in flight. `ci.yml` keys its runs by `head_sha`, not by branch: the run
 * already pushed for this sha answers for the new round too, from whichever
 * pull request first opened it, so a round finding one here must not push,
 * must not open a draft and must not close anything.
 */
export async function reusablePullRequest(
  port: GithubPort,
  input: { cwd: string; repo: string; taskId: string; sha: string },
): Promise<Got<PullRequestRef | null>> {
  const open = await port.openPullRequests(input.cwd, input.repo);
  if (!open.ok) return open;
  const tag = cardTag(input.taskId);
  const found = open.value.find((p) => p.title.includes(tag) && p.headRefOid === input.sha);
  return { ok: true, value: found ?? null };
}

const isLive = (run: GithubRun): boolean => run.status === "queued" || run.status === "in_progress" || run.status === "waiting" || run.status === "pending";

/**
 * A redelivery supersedes what the same card delivered before.
 *
 * `ci.yml` cancels in-progress runs by branch name only, so a card handed back
 * on a NEW branch left the old pull request and its run alive to the end, each
 * one holding runners the real runs queue behind. This closes the card's other
 * open pull requests ("superseded by #N") and cancels their live runs, and on
 * the same branch it cancels live runs of an older commit.
 *
 * THE CARD FILTER IS THE WHOLE SAFETY: a pull request is touched only when its
 * title carries this card's tag, and `main` is never a head. Housekeeping, so
 * it returns what it did and never throws; the branches are not deleted.
 */
export async function supersedePreviousDelivery(
  port: GithubPort,
  input: { cwd: string; repo: string; taskId: string; branch: string; sha: string; pr: PullRequestRef; baseBranch: string },
): Promise<SupersedeOutcome> {
  const { cwd, repo, branch, sha, pr, baseBranch } = input;
  const out = await closeOtherRounds(port, {
    cwd, repo, taskId: input.taskId, branch, baseBranch, keep: pr.number,
    comment: `Superseded by #${pr.number}: the card was redelivered on \`${branch}\`.`,
  });
  if (branch !== baseBranch) await cancelLive(port, repo, branch, (r) => r.head_sha !== sha, out);
  return out;
}

type SupersedeOutcome = { closed: number[]; cancelled: number[]; problems: string[] };

async function cancelLive(port: GithubPort, repo: string, head: string, keep: (run: GithubRun) => boolean, out: SupersedeOutcome): Promise<void> {
  const runs = await port.branchRuns(repo, head);
  if (!runs.ok) { out.problems.push(runs.error); return; }
  const ids = runs.value.filter((r) => isLive(r) && keep(r)).map((r) => r.id);
  if (ids.length === 0) return;
  // One bulk operation, not a loop of `gh run cancel`: 28 of them in a row got the Mac
  // blocked by the router's IDS (18/12/2026). The port paces it, or sends it from a node.
  const done = port.cancelRuns
    ? await port.cancelRuns(repo, ids)
    : await Promise.all(ids.map((id) => port.cancelRun(repo, id)));
  ids.forEach((id, i) => {
    const d = done[i] ?? { ok: false as const, error: `no answer for run ${id}` };
    if (d.ok) out.cancelled.push(id);
    else out.problems.push(d.error);
  });
}

/** The card's open DRAFT pull requests on a head other than `branch` (never `main`, never `keep`): closed with `comment`, their live runs cancelled. */
export async function closeOtherRounds(
  port: GithubPort,
  input: { cwd: string; repo: string; taskId: string; branch: string; baseBranch: string; keep?: number; comment: string },
): Promise<SupersedeOutcome> {
  const out: SupersedeOutcome = { closed: [], cancelled: [], problems: [] };
  const { cwd, repo, branch, baseBranch } = input;
  const open = await port.openPullRequests(cwd, repo);
  if (!open.ok) { out.problems.push(open.error); return out; }
  const tag = cardTag(input.taskId);
  // Only drafts: a round marked ready or sitting in the merge queue is a person's (or the land's) decision, never housekeeping.
  const stale = open.value.filter((p) => p.title.includes(tag) && p.isDraft === true && p.number !== input.keep
    && p.headRefName !== branch && p.headRefName !== baseBranch);
  for (const old of stale) {
    const closed = await port.closePullRequest(cwd, repo, old.number, input.comment);
    if (!closed.ok) { out.problems.push(closed.error); continue; }
    out.closed.push(old.number);
    await cancelLive(port, repo, old.headRefName, () => true, out);
  }
  return out;
}

/**
 * A NEW ROUND ON A NEW BRANCH ENDS THE PULL REQUESTS OF THE ROUNDS BEFORE IT.
 *
 * `supersedePreviousDelivery` fires only once the new round has opened its own
 * pull request, which is after its local commands are green and its push is
 * done. A card that came back to its agent and restarted on a new branch
 * often never gets there - `gates:fast` red, a round cut by a restart, an
 * agent still working - and the pull request of the previous round stayed
 * open with its run holding runners: 18 of them closed by hand on 18/11/2026,
 * each with a card already on another branch. So the round closes them the
 * moment it starts, from the branch its checkout is on. Same card filter as
 * above; a checkout on `main` or on no branch touches nothing.
 */
export async function supersedeEarlierRounds(
  port: GithubPort,
  input: { cwd: string; taskId: string; baseBranch: string },
): Promise<SupersedeOutcome> {
  const none: SupersedeOutcome = { closed: [], cancelled: [], problems: [] };
  const branch = await port.branch(input.cwd);
  if (!branch.ok) return { ...none, problems: [branch.error] };
  if (!branch.value || branch.value === input.baseBranch) return none;
  const repo = await port.repo(input.cwd);
  if (!repo.ok) return { ...none, problems: [repo.error] };
  return closeOtherRounds(port, {
    cwd: input.cwd, repo: repo.value, taskId: input.taskId, branch: branch.value, baseBranch: input.baseBranch,
    comment: `Superseded: the card started a new round on \`${branch.value}\`, this pull request belonged to an earlier one.`,
  });
}

