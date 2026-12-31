/**
 * THE CARD'S PULL REQUEST, AS GITHUB SEES IT: open and in the merge queue, merged, or neither.
 *
 * Two cards on 18/12 lost a night to a board that did not ask. Card 5f72fa4e (PR #4097) was in the
 * merge queue when the local land declared it failed for a `gates:fast` red measured on a Mac at load
 * 60-100: the card went back to its agent while the queue merged the pull request (0ca07234f8), and it
 * stayed "in progress", land "unlanded", work on main. Card 7a60e80e (PR #4007, second in the queue)
 * had origin/main merged into its branch and pushed (fea626e583): the new head took it out of the queue.
 *
 * A pull request whose base is another branch is not the board's to land at all: no realign, no push.
 *
 * So two questions are asked of GitHub before the board touches such a card:
 *   - in the merge queue (`mergeQueueEntry` not null): the merge group decides. No realign, no push,
 *     no local gate, and the land waits;
 *   - MERGED into the default branch: the card is done, whatever column it sits in, and its thread
 *     names the commit on main;
 *   - thrown out of the queue, for any reason, with the branch's tip as its head: no realign, no push
 *     and no re-arm, ever (card 468346c5, PR #4143). Only when GitHub says failed checks do the merge
 *     group's jobs say whose red it is (`merge-queue-ejection.ts`): the card's own goes back to its
 *     agent with the job and its log. Putting the PR back in the queue is the business of `requeueDequeued`.
 *
 * The answer has the shape of `gh pr view --json state,mergedAt,mergeQueueEntry,mergeCommit`. The
 * reader asks GraphQL for the same fields of the branch's newest pull request, because a `gh` older
 * than the field (2.89 lists no `mergeQueueEntry`) refuses the `--json` form outright.
 */
import { githubPort, spawnCapped, type Got } from "./ci-evidence";
import type { QueueRedGate } from "../../scripts/lib/ci/ci-queue-red-hold";
import { decideEjection, ghEjectionEvidence, type EjectionDecision, type EjectionEvidenceReader, type EjectionRetry } from "../../scripts/lib/ci/merge-queue-ejection";

/** One queue event of the timeline, GraphQL names (`RemovedFromMergeQueueEvent` carries `reason`). */
export interface QueueTimelineJson { __typename?: string; reason?: string | null; createdAt?: string | null }

/** One pull request in the shape `gh pr view --json` prints (GraphQL field names). */
export interface CardPullRequestJson {
  number?: number;
  state?: string;
  mergedAt?: string | null;
  mergeQueueEntry?: { state?: string; position?: number } | null;
  mergeCommit?: { oid?: string } | null;
  /** Present when the GraphQL reader asked it; `gh pr view` without it leaves the base unknown. */
  baseRefName?: string;
  headRefOid?: string | null;
  /** GraphQL only: the queue events, oldest first (added, removed, a new commit, a force push). */
  timelineItems?: { nodes?: QueueTimelineJson[] } | null;
}

/** The pull request's last queue event is a removal, whatever its reason. */
export interface QueueEjection {
  reason: string;
  at: string | null;
  /** GitHub's reason is failed checks: the merge group's jobs can say whose red it was. */
  failedChecks: boolean;
  /** Removals for failed checks before this one, on the same head (since the last push). */
  earlierFailedChecks: number;
}

export interface CardPullRequest {
  number: number | null;
  state: "OPEN" | "CLOSED" | "MERGED";
  mergedAt: string | null;
  /** `mergeQueueEntry` is not null: GitHub's merge group owns the land. */
  inMergeQueue: boolean;
  /** The commit the merge put on the base branch, when merged. */
  mergeCommit: string | null;
  /** The base is the repository's default branch; `null` when the answer did not say. */
  intoDefault: boolean | null;
  /** Name of the base branch, when the answer said it. */
  base?: string;
  headRefOid: string | null;
  /** Open, out of the queue, and the last queue event a removal; `null` otherwise. */
  ejected: QueueEjection | null;
}

const FAILED_CHECKS = /failed[\s_-]*checks?/i;

/** The last queue event, when it is a removal (any reason: `manual` too). */
function ejectionOf(nodes: readonly QueueTimelineJson[] | undefined): QueueEjection | null {
  const last = nodes?.at(-1);
  if (last?.__typename !== "RemovedFromMergeQueueEvent") return null;
  let earlier = 0;
  for (const node of nodes!.slice(0, -1)) {
    if (node.__typename === "PullRequestCommit" || node.__typename === "HeadRefForcePushedEvent") earlier = 0;
    else if (node.__typename === "RemovedFromMergeQueueEvent" && FAILED_CHECKS.test(node.reason ?? "")) earlier++;
  }
  return { reason: last.reason ?? "", at: last.createdAt ?? null, failedChecks: FAILED_CHECKS.test(last.reason ?? ""), earlierFailedChecks: earlier };
}

/** Normalizes one answer. `null` = not a pull request (no `state`). */
export function parseCardPullRequest(raw: CardPullRequestJson | null | undefined, defaultBranch?: string | null): CardPullRequest | null {
  if (!raw || typeof raw.state !== "string") return null;
  const state = raw.state === "MERGED" || raw.state === "CLOSED" ? raw.state : "OPEN";
  return {
    number: typeof raw.number === "number" ? raw.number : null,
    state,
    mergedAt: raw.mergedAt ?? null,
    // A merged or closed pull request has left the queue whatever a stale field says.
    inMergeQueue: state === "OPEN" && raw.mergeQueueEntry != null,
    mergeCommit: raw.mergeCommit?.oid?.trim() || null,
    intoDefault: raw.baseRefName && defaultBranch ? raw.baseRefName === defaultBranch : null,
    base: raw.baseRefName,
    headRefOid: raw.headRefOid?.trim() || null,
    ejected: state === "OPEN" && raw.mergeQueueEntry == null ? ejectionOf(raw.timelineItems?.nodes) : null,
  };
}

/**
 * Why the board does not land a card whose pull request targets another branch: it merges into the
 * default branch only, so merging main into the card's branch or reporting it landed would both be wrong.
 */
export function otherBaseReason(pr: number | null, base: string | undefined, merged: boolean): string {
  const which = pr ? `la PR #${pr}` : "la PR della card";
  const named = base ? `'${base}'` : "un altro ramo";
  return merged
    ? `${which} è stata unita in ${named}, non nel ramo principale: il lavoro non è atterrato. Ci arriva quando chi porta avanti ${named} lo unisce nel ramo principale; la board non unisce niente`
    : `${which} ha come base ${named}, non il ramo principale: la unisce chi porta avanti ${named} (su GitHub o con la procedura di quel ramo), non la board. Nessuna unione di main nel ramo`;
}

/** The merge queue owns this card's land: an open pull request with a `mergeQueueEntry`. */
export function queuedOnGithub(pr: Got<CardPullRequest | null> | null | undefined): pr is { ok: true; value: CardPullRequest } {
  return !!pr && pr.ok && !!pr.value && pr.value.inMergeQueue;
}

/** The pull request is merged into the default branch (or a base nobody named), with a commit to cite. */
export function mergedOnGithub(pr: Got<CardPullRequest | null> | null | undefined): pr is { ok: true; value: CardPullRequest & { mergeCommit: string } } {
  return !!pr && pr.ok && !!pr.value && pr.value.state === "MERGED" && pr.value.intoDefault !== false && !!pr.value.mergeCommit;
}

export type CardPullRequestReader = (cwd: string, branch: string) => Promise<Got<CardPullRequest | null>>;

/** What the land needs to judge an ejection: the jobs of the merge group, and the repository slug. */
export interface EjectionPorts { evidence?: EjectionEvidenceReader; repo?: (cwd: string) => Promise<Got<string>>; queueRed?: QueueRedGate }

/**
 * The way back into the queue for a removal that predates the approval: `approvedAt` is when the card was
 * last approved, `forcedAt` when it was last approved over a merge group's red (the only approval that
 * re-arms a removal for failed checks).
 */
export interface Rearm { approvedAt: string | null; forcedAt?: string | null; enqueue: EjectionRetry["enqueue"] }

/**
 * Why the land stops before any realign, push or local gate; `null` = it goes on as before (no pull
 * request, GitHub silent, or a branch that moved past what the queue saw). Queued, the merge group
 * decides: a realign's push would take the PR out of the queue (card 7a60e80e), and a local gate could
 * send the card back to its agent (card 5f72fa4e, merged anyway). Ejected for failed checks with the
 * branch's tip as its head, whatever the reason, the board never realigns, pushes or re-arms (card
 * 468346c5, PR #4143); for failed checks the merge group's jobs say if the card goes back to its agent,
 * or, once per head, back in the queue when they name only tests the pull request never touched.
 */
export async function mergeQueueHold(
  ask: CardPullRequestReader, repoPath: string, branch: string, localTip: string | null = null, ports: EjectionPorts = {},
  rearm: Rearm | null = null,
): Promise<EjectionDecision | { code: "pull-request-land-failed"; reason: string } | null> {
  const pr = await ask(repoPath, branch).catch((e: unknown): Got<CardPullRequest | null> => ({ ok: false, error: String(e) }));
  // Before the queue: a base that is not the default branch stops the land, queued there or not.
  if (pr.ok && pr.value && pr.value.intoDefault === false && pr.value.state !== "CLOSED") {
    return { code: "pull-request-land-failed", reason: otherBaseReason(pr.value.number, pr.value.base, pr.value.state === "MERGED") };
  }
  if (queuedOnGithub(pr)) {
    const which = pr.value.number ? `#${pr.value.number}` : `di '${branch}'`;
    return { code: "pull-request-waiting-ci", reason: `PR ${which} nella merge queue di GitHub: decide il gruppo di merge. Niente riallineamento, niente push e nessun cancello locale finché è in coda` };
  }
  if (!pr.ok || !pr.value?.ejected || !pr.value.number || !pr.value.headRefOid) return null;
  // A tip past the ejected head is new work (the agent's fix): the land judges it as any other.
  if (!localTip || localTip !== pr.value.headRefOid) return null;
  // A person or the crew approved AFTER the removal: the removal no longer means "leave it out".
  // One re-arm per removal: the new removal is later than the approval, so the next land waits again.
  const at = Date.parse(pr.value.ejected.at ?? "");
  const after = (stamp: string | null | undefined): boolean => !!stamp && Number.isFinite(at) && Date.parse(stamp) > at;
  const forced = after(rearm?.forcedAt);
  if (!pr.value.ejected.failedChecks || forced) {
    if (rearm && (forced || after(rearm.approvedAt))) {
      const put = await rearm.enqueue(pr.value.number, pr.value.headRefOid).catch((e: unknown): Got<string> => ({ ok: false, error: String(e) }));
      if (put.ok) {
        return { code: "pull-request-waiting-ci", reason: `PR #${pr.value.number} rimessa nella merge queue dopo l'approvazione: decide il gruppo di merge`,
          note: `La PR #${pr.value.number} era uscita dalla merge queue (${pr.value.ejected.reason || "motivo non detto"}) prima dell'approvazione: rimessa in coda sulla stessa testa, una sola volta.` };
      }
      return { code: "pull-request-waiting-ci", reason: `PR #${pr.value.number} uscita dalla merge queue (${pr.value.ejected.reason || "motivo non detto"}) prima dell'approvazione, ma non riesco a rimetterla in coda: ${put.error.slice(0, 200)}` };
    }
    return { code: "pull-request-waiting-ci", reason: `PR #${pr.value.number} uscita dalla merge queue (${pr.value.ejected.reason || "motivo non detto"}) sullo stesso commit del ramo: niente riallineamento, push né riarmo da parte della board` };
  }
  const slug = await (ports.repo ?? ((cwd: string) => githubPort().repo(cwd)))(repoPath).catch((e: unknown): Got<string> => ({ ok: false, error: String(e) }));
  const evidence = slug.ok
    ? await (ports.evidence ?? ghEjectionEvidence(spawnCapped))(repoPath, slug.value, pr.value.number, pr.value.ejected.at)
      .catch((e: unknown) => ({ ok: false as const, error: String(e) }))
    : slug;
  const retry = rearm ? { earlierRed: pr.value.ejected.earlierFailedChecks > 0, enqueue: rearm.enqueue } : undefined;
  const gate = ports.queueRed;
  const queueRed = gate && ((runId: number) => gate(repoPath, runId, pr.value!.ejected!.at ?? null, branch));
  return decideEjection(evidence, pr.value.number, pr.value.headRefOid, slug.ok ? slug.value : "<owner>/<repo>", retry, queueRed);
}

const QUERY = "query($o:String!,$n:String!,$b:String!){repository(owner:$o,name:$n){defaultBranchRef{name} pullRequests(headRefName:$b,first:1,orderBy:{field:CREATED_AT,direction:DESC}){nodes{number state mergedAt baseRefName headRefOid mergeQueueEntry{state position} mergeCommit{oid} timelineItems(last:20,itemTypes:[ADDED_TO_MERGE_QUEUE_EVENT,REMOVED_FROM_MERGE_QUEUE_EVENT,HEAD_REF_FORCE_PUSHED_EVENT,PULL_REQUEST_COMMIT]){nodes{__typename ... on RemovedFromMergeQueueEvent{reason createdAt}}}}}}}";

/** The newest pull request of `branch` on the checkout's origin. A lookup that fails is `ok: false`, never "no pull request". */
export async function readCardPullRequest(cwd: string, branch: string, run: typeof spawnCapped = spawnCapped): Promise<Got<CardPullRequest | null>> {
  const name = branch.replace(/^origin\//, "").trim();
  if (!name) return { ok: true, value: null };
  const slug = await githubPort().repo(cwd);
  if (!slug.ok) return slug;
  const [owner, repo] = slug.value.split("/");
  const r = await run(["gh", "api", "graphql", "-f", `query=${QUERY}`, "-f", `o=${owner}`, "-f", `n=${repo}`, "-f", `b=${name}`], cwd);
  if (r.code !== 0) return { ok: false, error: `gh api graphql exited ${r.code}: ${(r.err || r.out).trim().slice(0, 300)}` };
  try {
    const parsed = JSON.parse(r.out) as { data?: { repository?: { defaultBranchRef?: { name?: string } | null; pullRequests?: { nodes?: CardPullRequestJson[] } } | null } };
    const nodes = parsed.data?.repository?.pullRequests?.nodes;
    if (!nodes) return { ok: false, error: "gh api graphql: no pull requests in the answer" };
    return { ok: true, value: parseCardPullRequest(nodes[0], parsed.data?.repository?.defaultBranchRef?.name ?? null) };
  } catch (e) {
    return { ok: false, error: `gh api graphql: unreadable answer (${e instanceof Error ? e.message : String(e)})` };
  }
}
