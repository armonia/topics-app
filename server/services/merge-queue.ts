/**
 * IS GITHUB'S MERGE QUEUE ON FOR `main` OF THIS REPO?
 *
 * With a ruleset that puts `main` behind a merge queue, a direct push of main
 * is refused for every user but the bypass app, and `gh pr merge --merge`
 * contradicts the queue's own method. So the land asks this once per repo
 * (cached a few minutes: a ruleset changes rarely, a land happens often) and,
 * when the answer is yes, never pushes main: it enqueues the card's pull
 * request and lets GitHub merge it (land-via-pull-request.ts landThroughQueue).
 *
 * An unreadable answer (gh missing, network down) is "no" and is NOT cached:
 * the next land asks again, and the path taken is today's.
 */
import { spawnCapped } from "./ci-evidence";

export type QueueQuery = (cwd: string, repo: string) => Promise<boolean | null>;

const TTL_MS = 5 * 60_000;
const cache = new Map<string, { on: boolean; at: number }>();

/** The real question: GraphQL `mergeQueue(branch:"main")` is null when no queue guards the branch. */
export const ghMergeQueueQuery: QueueQuery = async (cwd, repo) => {
  const [owner, name] = repo.split("/");
  if (!owner || !name) return null;
  const r = await spawnCapped([
    "gh", "api", "graphql",
    "-f", "query=query($o:String!,$n:String!){repository(owner:$o,name:$n){mergeQueue(branch:\"main\"){url}}}",
    "-f", `o=${owner}`, "-f", `n=${name}`,
  ], cwd);
  if (r.code !== 0) return null;
  try {
    const parsed = JSON.parse(r.out) as { data?: { repository?: { mergeQueue?: { url?: string } | null } | null } };
    if (!parsed.data?.repository) return null;
    return Boolean(parsed.data.repository.mergeQueue?.url);
  } catch { return null; }
};

export async function mergeQueueOn(cwd: string, repo: string, query: QueueQuery = ghMergeQueueQuery, now: () => number = Date.now): Promise<boolean> {
  const hit = cache.get(repo);
  if (hit && now() - hit.at < TTL_MS) return hit.on;
  const on = await query(cwd, repo).catch(() => null);
  if (on === null) return false;
  cache.set(repo, { on, at: now() });
  return on;
}

/** @internal Test seam: forget the cached answers. */
export function resetMergeQueueCache(): void { cache.clear(); }
