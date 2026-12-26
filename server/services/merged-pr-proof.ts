/**
 * The land proof read from GitHub: is the delivered commit carried by a MERGED pull request of the
 * branch into the default branch? Asked by `notOnMain` as its last witness, when the local main lags
 * the squash. Card f7778c9f (13/12): a later pull request of the same branch, closed by a land that
 * found nothing to bring, hid the merged one, so every merged pull request of the branch counts.
 */
import { spawnCapped, type Got, type QueuedPullRequest } from "./ci-evidence";

/** How many merged pull requests of one branch are read. Past this the answer is not trusted (fail closed). */
export const MERGED_PR_LIMIT = 20;

const QUERY = `query($o:String!,$n:String!,$b:String!){repository(owner:$o,name:$n){defaultBranchRef{name} pullRequests(headRefName:$b,states:[MERGED],first:${MERGED_PR_LIMIT},orderBy:{field:CREATED_AT,direction:DESC}){pageInfo{hasNextPage} nodes{number baseRefName headRefOid mergedAt mergeCommit{oid}}}}}`;

type Node = { number: number; baseRefName?: string; headRefOid?: string; mergedAt?: string | null; mergeCommit?: { oid: string } | null };
type Answer = { data?: { repository?: { defaultBranchRef?: { name?: string } | null; pullRequests?: { pageInfo?: { hasNextPage?: boolean }; nodes?: Node[] } } | null } };

/** Parses the GraphQL answer. Throws when it is incomplete or truncated: a partial list could miss the merge. */
export function parseMergedPullRequests(out: string): QueuedPullRequest[] {
  const parsed = JSON.parse(out) as Answer;
  const pulls = parsed.data?.repository?.pullRequests;
  if (!pulls?.nodes) throw new Error("no pull requests in the answer");
  if (pulls.pageInfo?.hasNextPage || pulls.nodes.length > MERGED_PR_LIMIT) throw new Error(`more than ${MERGED_PR_LIMIT} merged pull requests`);
  const main = parsed.data?.repository?.defaultBranchRef?.name;
  return pulls.nodes.map((p) => ({
    number: p.number, state: "MERGED" as const, mergeCommit: p.mergeCommit?.oid ?? null, headRefOid: p.headRefOid ?? null,
    armed: false, dequeued: false, intoDefault: Boolean(p.baseRefName) && p.baseRefName === main,
    ...(p.mergedAt ? { mergedAt: p.mergedAt } : {}),
  }));
}

/** Every MERGED pull request of `branch` in `repo` (owner/name), newest first. Errors and rate limits come back as `ok: false`. */
export async function fetchMergedPullRequests(cwd: string, repo: string, branch: string, run: typeof spawnCapped = spawnCapped): Promise<Got<QueuedPullRequest[]>> {
  const [owner, name] = repo.split("/");
  const r = await run(["gh", "api", "graphql", "-f", `query=${QUERY}`, "-f", `o=${owner}`, "-f", `n=${name}`, "-f", `b=${branch}`], cwd);
  if (r.code !== 0) return { ok: false, error: `gh api graphql exited ${r.code}: ${(r.err || r.out).trim().slice(0, 400)}` };
  try { return { ok: true, value: parseMergedPullRequests(r.out) }; } catch (e) {
    return { ok: false, error: `gh api graphql: unreadable answer (${e instanceof Error ? e.message : String(e)})` };
  }
}

/**
 * True when one merged pull request carries `sha`: merged into the default branch, with a head that is
 * `sha` or descends from it. A failed lookup proves nothing, so it answers false.
 */
export async function mergedPullRequestCarries(got: Got<QueuedPullRequest[]>, sha: string, isAncestor: (sha: string, head: string) => Promise<boolean>): Promise<boolean> {
  if (!got.ok) return false;
  for (const pr of got.value) {
    if (pr.state !== "MERGED") continue;
    // A PR of the same branch merged into another branch never put the work on main.
    // An answer without the field proves nothing.
    if (pr.intoDefault !== true) continue;
    const head = pr.headRefOid;
    if (!head) continue;
    if (head === sha || (await isAncestor(sha, head))) return true;
  }
  return false;
}
