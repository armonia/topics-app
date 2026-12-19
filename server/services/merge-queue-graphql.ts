/**
 * The GraphQL that the land's merge-queue path sends through `gh api graphql`,
 * and the parsers of its answers. Kept apart from `ci-evidence.ts` so the port
 * there only wires argv to `call`: the queries and their reading live here,
 * testable on a JSON string without spawning `gh`.
 *
 * Three questions:
 *  - QUEUE_STATE_QUERY: the branch's latest pull request and what the queue did with it.
 *  - REQUEUE_STATE_QUERY: what a re-enqueue needs (node id, head, mergeability, required reds on the head).
 *  - ENQUEUE_MUTATION: `enqueuePullRequest` pinned to the expected head. Never `gh pr merge`.
 */
import type { QueuedPullRequest } from "./ci-evidence";

/** `mergeable`: GitHub's MERGEABLE / CONFLICTING / UNKNOWN. `requiredRed`: names of the required checks concluded red on the head. */
export type RequeueState = { id: string; headRefOid: string | null; mergeable: string; requiredRed: string[] };

/** Conclusions of a check run that are not a red: anything else concluded (failure, cancel, timeout...) is. */
const NOT_RED_CONCLUSIONS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

export const QUEUE_STATE_QUERY = "query($o:String!,$n:String!,$b:String!){repository(owner:$o,name:$n){defaultBranchRef{name} pullRequests(headRefName:$b,first:1,orderBy:{field:CREATED_AT,direction:DESC}){nodes{number state baseRefName headRefOid mergeCommit{oid} autoMergeRequest{enabledAt} mergeQueueEntry{state} timelineItems(last:50,itemTypes:[ADDED_TO_MERGE_QUEUE_EVENT,REMOVED_FROM_MERGE_QUEUE_EVENT,HEAD_REF_FORCE_PUSHED_EVENT,PULL_REQUEST_COMMIT]){nodes{__typename}}}}}}";

export const REQUEUE_STATE_QUERY = "query($o:String!,$n:String!,$p:Int!){repository(owner:$o,name:$n){pullRequest(number:$p){id headRefOid mergeable commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100){nodes{__typename ... on CheckRun{name status conclusion isRequired(pullRequestNumber:$p)} ... on StatusContext{context state isRequired(pullRequestNumber:$p)}}}}}}}}}}";

export const ENQUEUE_MUTATION = "mutation($id:ID!,$h:GitObjectID!){enqueuePullRequest(input:{pullRequestId:$id,expectedHeadOid:$h}){mergeQueueEntry{state}}}";

/** Reads QUEUE_STATE_QUERY's answer: null when the branch never had a pull request. */
export function parseQueueState(out: string): QueuedPullRequest | null {
  type Node = { number: number; state: string; baseRefName?: string; headRefOid?: string; mergeCommit?: { oid: string } | null; autoMergeRequest?: unknown; mergeQueueEntry?: unknown; timelineItems?: { nodes?: Array<{ __typename?: string }> } };
  const parsed = JSON.parse(out) as { data?: { repository?: { defaultBranchRef?: { name?: string } | null; pullRequests?: { nodes?: Node[] } } | null } };
  const nodes = parsed.data?.repository?.pullRequests?.nodes;
  if (!nodes) throw new Error("no pull requests in the answer");
  const p = nodes[0]; if (!p) return null;
  const state = p.state === "MERGED" || p.state === "CLOSED" ? p.state : "OPEN";
  const events = (p.timelineItems?.nodes ?? []).map((n) => n.__typename);
  const last = events.at(-1);
  // Removals since the head's last push: a new head starts the re-enqueue budget over.
  const lastPush = Math.max(events.lastIndexOf("HeadRefForcePushedEvent"), events.lastIndexOf("PullRequestCommit"));
  const dequeues = events.slice(lastPush + 1).filter((t) => t === "RemovedFromMergeQueueEvent").length;
  return { number: p.number, state, mergeCommit: p.mergeCommit?.oid ?? null, headRefOid: p.headRefOid ?? null, armed: Boolean(p.autoMergeRequest || p.mergeQueueEntry), dequeued: last === "RemovedFromMergeQueueEvent", dequeues, intoDefault: Boolean(p.baseRefName) && p.baseRefName === parsed.data?.repository?.defaultBranchRef?.name };
}

/** Reads REQUEUE_STATE_QUERY's answer. Only required checks count: an optional red never blocks a re-enqueue. */
export function parseRequeueState(out: string): RequeueState {
  type Ctx = { __typename?: string; name?: string; status?: string; conclusion?: string | null; context?: string; state?: string; isRequired?: boolean };
  type Pr = { id?: string; headRefOid?: string; mergeable?: string; commits?: { nodes?: Array<{ commit?: { statusCheckRollup?: { contexts?: { nodes?: Ctx[] } } | null } }> } };
  const p = (JSON.parse(out) as { data?: { repository?: { pullRequest?: Pr | null } | null } }).data?.repository?.pullRequest;
  if (!p?.id) throw new Error("no pull request in the answer");
  const contexts = p.commits?.nodes?.at(-1)?.commit?.statusCheckRollup?.contexts?.nodes ?? [];
  const requiredRed = contexts.filter((c) => c.isRequired && (c.__typename === "StatusContext"
    ? c.state === "FAILURE" || c.state === "ERROR"
    : c.status === "COMPLETED" && Boolean(c.conclusion) && !NOT_RED_CONCLUSIONS.has(String(c.conclusion))))
    .map((c) => c.name ?? c.context ?? "?");
  return { id: p.id, headRefOid: p.headRefOid ?? null, mergeable: p.mergeable ?? "UNKNOWN", requiredRed };
}

/** Reads ENQUEUE_MUTATION's answer: GraphQL errors or no queue entry are a refusal. */
export function parseEnqueued(out: string): "enqueued" {
  const parsed = JSON.parse(out) as { data?: { enqueuePullRequest?: { mergeQueueEntry?: unknown } | null }; errors?: Array<{ message?: string }> };
  if (parsed.errors?.length) throw new Error(parsed.errors.map((e) => e.message).join("; "));
  if (!parsed.data?.enqueuePullRequest?.mergeQueueEntry) throw new Error("GitHub returned no merge queue entry");
  return "enqueued";
}
