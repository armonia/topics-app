/**
 * A RUN THAT CLOSED WITH ZERO JOBS IS A CI THAT NEVER STARTED, and nothing but
 * another run can turn it into a verdict.
 *
 * On 29/11/2026 GitHub Actions answered every run of this repository with zero
 * jobs for 57 minutes (a "workflow file issue" / startup failure: the run is
 * created, concluded, and empty). Ten pull requests and main itself sat with no
 * verdict, and bringing them back took re-running each one BY HAND. The card
 * that waits (`CHECKS_NO_CI_VERDICT_STOP` in server/routes/tasks-land.ts) would
 * have waited forever: the review sweep measures the same commit again, finds
 * the same dead run, and reads the same nothing.
 *
 * So the wait asks GitHub to run those runs again, with a ceiling: one attempt
 * every `ZERO_JOB_RERUN_PAUSE_MS`, at most `ZERO_JOB_RERUN_MAX` of them per
 * commit. The ceiling is the whole point and not a precaution: a repository
 * whose workflow file is genuinely broken answers with zero jobs every single
 * time, and an unbounded retry would spend the Actions minutes of the account
 * on a run that cannot start until a person fixes the file.
 *
 * WHAT IS NEVER RE-RUN IS A RUN WITH JOBS. A run that has jobs has said
 * something, red included, and asking for another attempt would throw that
 * verdict away and answer with the next one: "retry until it passes" on a CI
 * gate (the same rule `ci-evidence.ts` follows for its own single rerun).
 *
 * The count lives on the card (`ci_rerun_*` columns), not in this process: the
 * server restarts on every land, and a counter in memory would hand out six
 * fresh attempts after each restart.
 */
import type { Database } from "bun:sqlite";
import { CI_CONFIG_PATH, githubPort, type GithubPort } from "./ci-evidence";

/** One attempt per card every ten minutes: a run takes minutes to even report its jobs. */
export const ZERO_JOB_RERUN_PAUSE_MS = 10 * 60_000;
/** Six attempts, i.e. an hour of trying: the outage that prompted this lasted 57 minutes. */
export const ZERO_JOB_RERUN_MAX = 6;

/** The slice of a GitHub run this read needs. */
export interface ZeroJobRun {
  id: number;
  status?: string | null;
  conclusion?: string | null;
  path?: string | null;
}

/** The three GitHub calls, narrowed from `GithubPort` so a test can answer them without `gh`. */
export interface ZeroJobRerunPort {
  runs(repo: string, sha: string): Promise<{ ok: true; value: ZeroJobRun[] } | { ok: false; error: string }>;
  jobs(repo: string, runId: number): Promise<{ ok: true; value: unknown[] } | { ok: false; error: string }>;
  rerun(repo: string, runId: number): Promise<{ ok: true; value: void } | { ok: false; error: string }>;
}

export interface ZeroJobRerunRecord { commit: string; at: number; tries: number }
export interface ZeroJobRerunStore {
  get(taskId: string): ZeroJobRerunRecord | undefined;
  set(taskId: string, rec: ZeroJobRerunRecord): void;
}

/** The store backed by the `ci_rerun_*` columns of `tasks`, so the ceiling survives a restart. */
export function sqliteZeroJobRerunStore(db: Database): ZeroJobRerunStore {
  return {
    get: (id) => {
      // `commit` is a reserved word in SQLite, hence the alias.
      const r = db.query("SELECT ci_rerun_commit AS lastCommit, ci_rerun_tries AS tries, ci_rerun_at AS at FROM tasks WHERE id = ?")
        .get(id) as { lastCommit: string | null; tries: number; at: number } | null;
      return r?.lastCommit ? { commit: r.lastCommit, tries: r.tries, at: r.at } : undefined;
    },
    set: (id, rec) => {
      db.run("UPDATE tasks SET ci_rerun_commit = ?, ci_rerun_tries = ?, ci_rerun_at = ? WHERE id = ?", [rec.commit, rec.tries, rec.at, id]);
    },
  };
}

/**
 * What the ask did. Every branch is an outcome someone reads: `capped` is the
 * one the card has to say out loud, because from there only a person moves it.
 */
export type ZeroJobRerunOutcome =
  | { kind: "too-soon" }
  | { kind: "capped"; tries: number }
  | { kind: "unreadable"; error: string }
  /** No run of this commit ended empty: there is nothing here to restart. */
  | { kind: "none" }
  | { kind: "rerun"; runs: number[]; tries: number; failed: string[] };

/** A run of the CI workflow (`ci.yml`, or an `@`-pinned reference to it). */
function isCiWorkflow(run: ZeroJobRun): boolean {
  const path = typeof run.path === "string" ? run.path : "";
  return path === CI_CONFIG_PATH || path.startsWith(`${CI_CONFIG_PATH}@`);
}

/**
 * Asks GitHub to run again every COMPLETED run of `commit` that holds no job at
 * all, within the ceiling. `workflowPath` empty = any workflow of the commit
 * counts (a repository whose CI is not `ci.yml`).
 */
export async function rerunZeroJobRuns(args: {
  taskId: string;
  repo: string;
  commit: string;
  port: ZeroJobRerunPort;
  store: ZeroJobRerunStore;
  now?: () => number;
  /** Only runs of this workflow are looked at; `null` = every workflow of the commit. */
  workflowPath?: string | null;
}): Promise<ZeroJobRerunOutcome> {
  const now = (args.now ?? Date.now)();
  const prev = args.store.get(args.taskId);
  const same = prev?.commit === args.commit;
  if (same && prev!.tries >= ZERO_JOB_RERUN_MAX) return { kind: "capped", tries: prev!.tries };
  if (same && now - prev!.at < ZERO_JOB_RERUN_PAUSE_MS) return { kind: "too-soon" };
  const tries = same ? prev!.tries : 0;
  // The clock is stamped for the LOOK, not for the rerun: a commit whose runs
  // are all healthy must not be asked of GitHub on every sweep either.
  args.store.set(args.taskId, { commit: args.commit, at: now, tries });
  const listed = await args.port.runs(args.repo, args.commit);
  if (!listed.ok) return { kind: "unreadable", error: listed.error };
  const scope = args.workflowPath === null ? listed.value : listed.value.filter(isCiWorkflow);
  const empty: number[] = [];
  for (const run of scope) {
    if (run.status !== "completed") continue; // still going: it may yet report jobs
    const jobs = await args.port.jobs(args.repo, run.id);
    if (!jobs.ok) return { kind: "unreadable", error: jobs.error };
    if (jobs.value.length === 0) empty.push(run.id);
  }
  if (!empty.length) return { kind: "none" };
  const failed: string[] = [];
  const done: number[] = [];
  for (const id of empty) {
    const again = await args.port.rerun(args.repo, id);
    if (again.ok) done.push(id);
    else failed.push(again.error);
  }
  // The attempt counts when GitHub accepted at least one restart; a refused
  // call is not an attempt spent, it is an error to report and try again later.
  const spent = done.length ? tries + 1 : tries;
  args.store.set(args.taskId, { commit: args.commit, at: now, tries: spent });
  return { kind: "rerun", runs: done, tries: spent, failed };
}

/** The real port, over the same `gh` calls the delivery's CI wait uses. */
export function realZeroJobRerunPort(port: GithubPort = githubPort()): ZeroJobRerunPort {
  return {
    runs: (repo, sha) => port.runs(repo, sha),
    jobs: (repo, runId) => port.jobs(repo, runId),
    rerun: (repo, runId) => port.rerun(repo, runId),
  };
}
