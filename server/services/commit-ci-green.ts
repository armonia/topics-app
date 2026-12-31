import { spawnCapped } from "./ci-evidence";
import type { GithubJob } from "./ci-evidence";
import { classifyEjection } from "../../scripts/lib/ci/merge-queue-ejection";

/**
 * What GitHub says about the CI of one exact commit: the CI workflow, and the «Rust server» one when the
 * commit has a run of it (its path filters decide). Green asks both.
 */
export type CommitCi =
  | { state: "green" }
  | { state: "red"; failed: string[]; url: string | null }
  | { state: "running" }
  /** GitHub answered and lists no run of this commit (yet: one is created a few seconds after a push). */
  | { state: "unlisted" }
  /** A run that ended without a verdict or on the machine's own red. */
  | { state: "absent" }
  /** GitHub did not answer: nothing is known, not even that there is no verdict. */
  | { state: "unread" };

/** The aggregating jobs of ci.yml: red only because another job is (or was cut), so they name nothing. */
const AGGREGATORS = new Set(["verdict", "check"]);
const RED = new Set(["failure", "timed_out"]);
const FULL_SHA = /^[0-9a-f]{40}$/i;
/** Runs in the list shared by every waiting delivery: one page of GitHub's API. */
const SHARED_RUNS = 100;
const RUN_FIELDS = "databaseId,attempt,headSha,status,conclusion,url";
/** `name:` of server-rs.yml, whose build and tests ci.yml does not run. */
const RUST_WORKFLOW = "Rust server";

type CiRun = { databaseId?: number; attempt?: number; headSha?: string; status?: string; conclusion?: string; url?: string; workflowName?: string; headBranch?: string };
type ViewJob = Omit<GithubJob, "id"> & { databaseId?: number };

function parsed<T>(out: string): T | null {
  try { return JSON.parse(out) as T; } catch { return null; }
}

/** The CI runs of the repository matching `filter`, newest first; null = GitHub did not answer. */
async function listRuns(repo: string, filter: string[], fields = RUN_FIELDS): Promise<CiRun[] | null> {
  const list = await spawnCapped(["gh", "run", "list", ...filter, "--json", fields], repo);
  if (list.code !== 0) return null;
  const runs = parsed<unknown>(list.out);
  return Array.isArray(runs) ? runs as CiRun[] : null;
}

const listCommitRuns = (repo: string, commit: string) => listRuns(repo, ["--commit", commit, "--workflow", "ci.yml", "--limit", "1"]);

/** The answer must be about this very commit: a green of another one says nothing. */
function isRunOf(run: CiRun, commit: string): boolean {
  const head = (run.headSha ?? "").toLowerCase();
  const want = commit.toLowerCase();
  return FULL_SHA.test(want) ? head === want : head.startsWith(want);
}

/**
 * The failed jobs the card's code wrote, read the way the merge queue and the reconciler read a run
 * (`classifyEjection`): a lost runner, a set-up step or a time limit is the machine's red, not the card's.
 */
function ownRedJobs(jobs: readonly GithubJob[]): string[] {
  if (classifyEjection(jobs).kind !== "own") return [];
  // `unit` only sums up its shards: when one of them is not green, the shard says whose red it is.
  const shardRed = jobs.some((j) => /^unit \(\d+\)$/.test(j.name) && j.conclusion !== "success" && j.conclusion !== "skipped");
  return jobs
    .filter((j) => RED.has(j.conclusion ?? "") && !AGGREGATORS.has(j.name) && !(j.name === "unit" && shardRed))
    .filter((j) => classifyEjection([j]).kind === "own")
    .map((j) => j.name);
}

async function judge(repo: string, run: CiRun): Promise<CommitCi> {
  const absent: CommitCi = { state: "absent" };
  if (run.status !== "completed") return { state: "running" };
  if (run.conclusion === "success") return { state: "green" };
  if (!RED.has(run.conclusion ?? "")) return absent;
  const view = await spawnCapped(["gh", "run", "view", String(run.databaseId), "--json", "jobs"], repo);
  if (view.code !== 0) return { state: "unread" };
  const jobs = parsed<{ jobs?: ViewJob[] }>(view.out)?.jobs ?? [];
  const failed = ownRedJobs(jobs.map((j) => ({ ...j, id: j.databaseId ?? 0 })));
  return failed.length ? { state: "red", failed, url: run.url ?? null } : absent;
}

/** Reads one listed run: `judge`, or a copy of it that remembers. */
type Judge = (repo: string, run: CiRun) => Promise<CommitCi>;

async function judgeListed(repo: string, commit: string, runs: CiRun[] | null, read: Judge): Promise<CommitCi> {
  if (!runs) return { state: "unread" };
  const run = runs[0];
  if (!run) return { state: "unlisted" };
  return isRunOf(run, commit) ? read(repo, run) : { state: "absent" };
}

/** Cancelled runs GitHub accepted to run again: it can keep listing the old attempt for a while. */
const rerunAsked = new Set<string>();

/**
 * Asks GitHub once to run a cancelled run again, and says whether a new attempt is coming. Never for a commit
 * its branch has moved past: the rerun would enter the concurrency group of the newer run and cancel it.
 */
async function rerunCancelled(repo: string, commit: string, run: CiRun): Promise<boolean> {
  if (run.attempt !== 1 || !run.headBranch) return false;
  const key = `${repo}:${run.databaseId}`;
  if (rerunAsked.has(key)) return true;
  const newest = await listRuns(repo, ["--workflow", "server-rs.yml", "--branch", run.headBranch, "--limit", "1"]);
  if (!newest?.[0] || !isRunOf(newest[0], commit)) return false;
  if ((await spawnCapped(["gh", "run", "rerun", String(run.databaseId)], repo)).code !== 0) return false;
  rerunAsked.add(key);
  return true;
}

/**
 * A green of ci.yml stands only when the «Rust server» run of the commit, if there is one, passed too.
 * Every workflow is listed and filtered here: asking for one by file fails on a repository that lacks it.
 */
async function withRust(repo: string, commit: string, ci: CommitCi, read: Judge): Promise<CommitCi> {
  if (ci.state !== "green") return ci;
  const runs = await listRuns(repo, ["--commit", commit, "--limit", String(SHARED_RUNS)], `${RUN_FIELDS},workflowName,headBranch`);
  if (!runs) return { state: "unread" };
  const rust = runs.find((r) => r.workflowName === RUST_WORKFLOW && isRunOf(r, commit));
  if (!rust) return ci;
  // Waited for like a run in progress: "no verdict" would send the card to a local measure without Rust tests.
  if (rust.status === "completed" && rust.conclusion === "cancelled" && await rerunCancelled(repo, commit, rust)) return { state: "running" };
  return read(repo, rust);
}

/** The latest CI of `commit`, read once. Never throws. */
export async function commitCi(repo: string, commit: string, read: Judge = judge): Promise<CommitCi> {
  if (!repo || !commit) return { state: "absent" };
  const ci = await judgeListed(repo, commit, await listCommitRuns(repo, commit), read);
  return withRust(repo, commit, ci, read);
}

/**
 * `commitCi` for many commits asked over and over: one list of the latest runs answers all of them for
 * `shareMs`, so the calls to GitHub do not grow with the number of deliveries waiting (the hourly limit
 * is 5000). A concluded attempt is read once. A commit the list does not carry, and a `fresh` question,
 * are asked on their own.
 */
export function createSharedCommitCi(shareMs: number) {
  const lists = new Map<string, { at: number; runs: Promise<CiRun[] | null> }>();
  const concluded = new Map<string, CommitCi>();
  /** Commits asked on their own with no run: a run created later shows up in the shared list. */
  const unlisted = new Set<string>();
  const read: Judge = async (repo, run) => {
    if (run.status !== "completed") return judge(repo, run);
    const key = `${repo}:${run.databaseId}:${run.attempt}`;
    const known = concluded.get(key);
    if (known) return known;
    const verdict = await judge(repo, run);
    if (verdict.state !== "unread") concluded.set(key, verdict);
    return verdict;
  };
  return async (repo: string, commit: string, opts?: { fresh?: boolean }): Promise<CommitCi> => {
    if (opts?.fresh || !repo || !commit) return commitCi(repo, commit, read);
    let list = lists.get(repo);
    if (!list || Date.now() - list.at >= shareMs) {
      list = { at: Date.now(), runs: listRuns(repo, ["--workflow", "ci.yml", "--limit", String(SHARED_RUNS)]) };
      lists.set(repo, list);
    }
    const runs = await list.runs;
    // A list GitHub refused (the hourly limit) is not asked again one commit at a time.
    if (!runs) return { state: "unread" };
    const run = runs.find((r) => isRunOf(r, commit));
    const key = `${repo}:${commit}`;
    // Listed once, it can also fall off the list again: then it is asked on its own.
    if (run) { unlisted.delete(key); return withRust(repo, commit, await read(repo, run), read); }
    if (unlisted.has(key)) return { state: "unlisted" };
    const own = await commitCi(repo, commit, read);
    if (own.state === "unlisted") unlisted.add(key);
    return own;
  };
}

/** True when the CI of a commit is green. */
export async function commitCiGreen(repo: string, commit: string): Promise<boolean> {
  return (await commitCi(repo, commit)).state === "green";
}
