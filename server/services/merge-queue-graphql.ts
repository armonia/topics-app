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
 *
 * And, over REST, why the queue threw it out: the jobs of its latest `merge_group`
 * run and the log of a red one (`merge-group-verdict.ts` reads them).
 * `mergeQueuePort` wires all of it to the port's `call`, so `ci-evidence.ts` holds one line of it.
 */
import type { GithubJob, GithubPort, Got, QueuedPullRequest } from "./ci-evidence";
import { logTail, type MergeGroupRun } from "./merge-group-verdict";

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
  // Unknown is not "another base": without both names the answer says neither yes nor no.
  const main = parsed.data?.repository?.defaultBranchRef?.name;
  const intoDefault = p.baseRefName && main ? p.baseRefName === main : undefined;
  return { number: p.number, state, mergeCommit: p.mergeCommit?.oid ?? null, headRefOid: p.headRefOid ?? null, armed: Boolean(p.autoMergeRequest || p.mergeQueueEntry), dequeued: last === "RemovedFromMergeQueueEvent", dequeues, intoDefault, base: p.baseRefName };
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

type GroupRun = { id: number; head_branch?: string; head_sha: string; status: string; conclusion: string | null; html_url: string };

/**
 * Reads the `merge_group` runs list: the completed runs of the pull request's LATEST group
 * (branch `gh-readonly-queue/<base>/pr-<n>-<sha>`, newest first as GitHub lists them),
 * or null when the queue never ran a group for it. Every workflow of that group counts.
 */
export function parseGroupRuns(out: string, pr: number): { url: string; sha: string; ids: number[] } | null {
  const runs = (JSON.parse(out) as { workflow_runs?: GroupRun[] }).workflow_runs;
  if (!Array.isArray(runs)) throw new Error('no "workflow_runs" array in the answer');
  const mine = new RegExp(`/pr-${pr}-[0-9a-f]{40}$`);
  const latest = runs.find((r) => r.status === "completed" && mine.test(r.head_branch ?? ""));
  if (!latest) return null;
  const group = runs.filter((r) => r.status === "completed" && r.head_sha === latest.head_sha && mine.test(r.head_branch ?? ""));
  // A green workflow of the group has no red job to read: only the others are asked for their jobs.
  const red = group.filter((r) => r.conclusion !== "success" && r.conclusion !== "skipped");
  return { url: (red[0] ?? latest).html_url, sha: latest.head_sha, ids: red.map((r) => r.id) };
}

/** Pages of 100 merge_group runs read before giving up on a group. */
const GROUP_RUN_PAGES = 5;

type Call = <T>(argv: string[], cwd: string, parse: (out: string) => T) => Promise<Got<T>>;

/** The merge queue half of the real port: GraphQL and REST through `gh api`, never `gh pr merge`. */
export function mergeQueuePort(call: Call): Required<Pick<GithubPort, "queueState" | "requeueState" | "enqueuePullRequest" | "mergeGroupRun" | "jobLogTail">> {
  const graphql = (query: string, vars: string[]) => ["gh", "api", "graphql", "-f", `query=${query}`, ...vars];
  return {
    queueState: (cwd, repo, branch) => {
      const [owner, name] = repo.split("/");
      return call(graphql(QUEUE_STATE_QUERY, ["-f", `o=${owner}`, "-f", `n=${name}`, "-f", `b=${branch}`]), cwd, parseQueueState);
    },
    requeueState: (cwd, repo, pr) => {
      const [owner, name] = repo.split("/");
      return call(graphql(REQUEUE_STATE_QUERY, ["-f", `o=${owner}`, "-f", `n=${name}`, "-F", `p=${pr}`]), cwd, parseRequeueState);
    },
    enqueuePullRequest: (cwd, pullRequestId, expectedHead) =>
      call(graphql(ENQUEUE_MUTATION, ["-f", `id=${pullRequestId}`, "-f", `h=${expectedHead}`]), cwd, parseEnqueued),
    mergeGroupRun: async (cwd, repo, pr): Promise<Got<MergeGroupRun | null>> => {
      // A busy queue pushes the group out of the newest 100 runs: walk the pages until it shows up (21/12 card bab67915).
      type Page = { group: ReturnType<typeof parseGroupRuns>; full: boolean };
      let listed: Got<Page> = { ok: true, value: { group: null, full: false } };
      for (let page = 1; page <= GROUP_RUN_PAGES; page++) {
        listed = await call(["gh", "api", `repos/${repo}/actions/runs?event=merge_group&per_page=100&page=${page}`], cwd,
          (o): Page => ({ group: parseGroupRuns(o, pr), full: (JSON.parse(o) as { workflow_runs?: unknown[] }).workflow_runs?.length === 100 }));
        if (!listed.ok || listed.value.group || !listed.value.full) break;
      }
      if (!listed.ok) return listed as Got<null>;
      if (!listed.value.group) return { ok: true, value: null };
      const found = listed.value.group;
      const jobs: GithubJob[] = [];
      for (const id of found.ids) {
        const got = await call(["gh", "api", `repos/${repo}/actions/runs/${id}/jobs?filter=latest&per_page=100`], cwd,
          (o) => (JSON.parse(o) as { jobs?: GithubJob[] }).jobs ?? []);
        if (!got.ok) return got;
        jobs.push(...got.value);
      }
      return { ok: true, value: { url: found.url, sha: found.sha, jobs } };
    },
    jobLogTail: (cwd, repo, jobId) => call(["gh", "api", `repos/${repo}/actions/jobs/${jobId}/logs`], cwd, (o) => logTail(o)),
  };
}
