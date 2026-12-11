/**
 * IS GITHUB'S MERGE QUEUE ON FOR `main` OF THIS REPO?
 *
 * With a ruleset that puts `main` behind a merge queue, a direct push of main
 * is refused for every user but the bypass app, and `gh pr merge --merge`
 * contradicts the queue's own method. So the land asks this once per repo
 * (cached a few minutes: a ruleset changes rarely, a land happens often) and,
 * when the answer is "on", never pushes main: it enqueues the card's pull
 * request and lets GitHub merge it (land-via-pull-request.ts landThroughQueue).
 *
 * Three answers, never two: an unreadable answer (network, a 502, the shared
 * 5000/h GraphQL quota) is NOT "off". Reading it as "off" sent the land back to
 * the local merge and a push the ruleset refuses, local main drifted from
 * origin, and every later `merge --ff-only` failed. So a failed query falls back
 * to the last answer that was read, however old ("there was a queue" stays true
 * until a successful query says otherwise), and with no answer ever read it is
 * "unknown": callers must neither merge locally nor push main.
 */
import { spawnCapped } from "./ci-evidence";

export type QueueMode = "on" | "off" | "unknown";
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

export async function mergeQueueOn(cwd: string, repo: string, query: QueueQuery = ghMergeQueueQuery, now: () => number = Date.now): Promise<QueueMode> {
  const hit = cache.get(repo);
  if (hit && now() - hit.at < TTL_MS) return hit.on ? "on" : "off";
  const on = await query(cwd, repo).catch(() => null);
  // The last answer read stays valid past its TTL: only a successful query may change it.
  if (on === null) return hit ? (hit.on ? "on" : "off") : "unknown";
  cache.set(repo, { on, at: now() });
  return on ? "on" : "off";
}

/** Reason shown on the card when nothing was ever read about the queue. */
export const QUEUE_UNKNOWN_REASON = "stato della merge queue di main sconosciuto (GitHub non risponde): niente merge locale né push di main, il land riprova al giro successivo";

/** @internal Test seam: forget the cached answers. */
export function resetMergeQueueCache(): void { cache.clear(); }
