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
 *
 * The last answer read is also written to `<state dir>/.state/merge-queue.json`
 * (the same small-state-file convention as command-process-groups): kept only
 * in memory, a boot while GitHub was down left every repo "unknown" and stopped
 * the land and the push of main even on repos with no queue at all.
 */
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnCapped } from "./ci-evidence";
import { writeFileAtomic } from "../../scripts/lib/state/atomic-write";
import { readJsonStateFile } from "../lib/state-file";
import { resolveStateDir } from "../../scripts/lib/state/data-dir";

export type QueueMode = "on" | "off" | "unknown";
export type QueueQuery = (cwd: string, repo: string) => Promise<boolean | null>;

const TTL_MS = 5 * 60_000;
type Known = { on: boolean; at: number };
const cache = new Map<string, Known>();

/** Where the last known answers survive a restart. */
export type QueueStore = { load(): Record<string, Known>; save(all: Record<string, Known>): void };

const fileStore: QueueStore = {
  load() {
    const data = readJsonStateFile(storePath(), "merge-queue") as { repos?: Record<string, Known> } | null;
    const out: Record<string, Known> = {};
    for (const [repo, v] of Object.entries(data?.repos ?? {})) {
      if (v && typeof v.on === "boolean" && typeof v.at === "number") out[repo] = { on: v.on, at: v.at };
    }
    return out;
  },
  save(all) {
    const path = storePath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileAtomic(path, JSON.stringify({ repos: all }));
  },
};
function storePath(): string { return join(resolveStateDir(process.cwd()), ".state", "merge-queue.json"); }

let store: QueueStore = fileStore;
let loaded = false;
/** Persisted answers seed the cache as already expired: a known fallback, never a reason to skip the query. */
function loadOnce(): void {
  if (loaded) return;
  loaded = true;
  let saved: Record<string, Known> = {};
  try { saved = store.load(); } catch (err) { console.error("[merge-queue] cannot read the persisted answers:", err); }
  for (const [repo, v] of Object.entries(saved)) if (!cache.has(repo)) cache.set(repo, { on: v.on, at: Number.NEGATIVE_INFINITY });
}
function persist(repo: string, known: Known): void {
  try {
    const all = store.load();
    all[repo] = known;
    store.save(all);
  } catch (err) { console.error("[merge-queue] cannot persist the answer:", err); }
}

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
  loadOnce();
  const hit = cache.get(repo);
  if (hit && now() - hit.at < TTL_MS) return hit.on ? "on" : "off";
  const on = await query(cwd, repo).catch(() => null);
  // The last answer read stays valid past its TTL: only a successful query may change it.
  if (on === null) return hit ? (hit.on ? "on" : "off") : "unknown";
  const known = { on, at: now() };
  cache.set(repo, known);
  if (hit?.on !== on || !Number.isFinite(hit.at)) persist(repo, known);
  return on ? "on" : "off";
}

/** Ten minutes: two cache lifetimes, so one cached answer counts but a fallback from an outage does not. */
export const FRESH_MAX_AGE_MS = 10 * 60_000;

/**
 * For decisions that only a queue known to be on may unlock (the pre-review gate):
 * the stale fallback `mergeQueueOn` keeps for the land is "unknown" here, so an
 * outage brings back the behaviour without the queue. Other callers are untouched.
 */
export async function freshMergeQueueOn(cwd: string, repo: string, query: QueueQuery = ghMergeQueueQuery, now: () => number = Date.now, maxAgeMs = FRESH_MAX_AGE_MS): Promise<QueueMode> {
  const mode = await mergeQueueOn(cwd, repo, query, now);
  const known = cache.get(repo);
  const age = known ? now() - known.at : Number.NaN;
  // A clock that went back gives a negative age: that answer is not fresh either.
  return age >= 0 && age <= maxAgeMs ? mode : "unknown";
}

/** Reason shown on the card when nothing was ever read about the queue. */
export const QUEUE_UNKNOWN_REASON = "stato della merge queue di main sconosciuto (GitHub non risponde): niente merge locale né push di main, il land riprova al giro successivo";

/** @internal Test seam: forget the cached answers, as a restart does (the store is read again). */
export function resetMergeQueueCache(): void { cache.clear(); loaded = false; }

/** @internal Test seam: replace the file store. */
export function setMergeQueueStore(next: QueueStore): void { store = next; loaded = false; }
