import type { CiEvidence, GithubPort } from "./ci-evidence";

/**
 * The part of a failed CI job log a delivery needs: the `(fail)` rows of the test
 * runner and the few rows before each one (the error text and stack frames name the
 * files). `gh run view --log-failed` prefixes every row with `job<TAB>step<TAB>timestamp`.
 */
const ROW_PREFIX = /^[^\t]*\t[^\t]*\t\S+\s?/;
const BEFORE = 6;
const MAX_ROWS = 80;

export function failLogExcerpt(log: string): string[] {
  const rows = log.split(/\r?\n/).map((r) => r.replace(ROW_PREFIX, "").trimEnd());
  const keep = new Set<number>();
  rows.forEach((row, i) => {
    if (!/^\(fail\)\s/.test(row.trim())) return;
    for (let j = Math.max(0, i - BEFORE); j <= i; j++) keep.add(j);
  });
  return [...keep].sort((a, b) => a - b).map((i) => rows[i]!).filter((r) => r.trim()).slice(0, MAX_ROWS);
}

/**
 * Jobs of a run that only summarise a verdict (`check`, `unit`): their log says "unit job of
 * this run: failure" and holds no `(fail)` row. The rows live in the job that ran the tests.
 */
const SUMMARY_JOBS = new Set(["check", "unit"]);
const MAX_LOG_JOBS = 4;

/** The `(fail)` rows of a red unit row, read from the log of the red job that ran the tests (`gates` on a pull request, `unit (N)` on a wide one). Empty when no log can be read: the row keeps its link. */
export async function redLogRows(port: GithubPort, repo: string, outcome: Exclude<CiEvidence, { kind: "pending" }>): Promise<string[]> {
  if (outcome.kind !== "fail" || !port.failedLog || !outcome.run) return [];
  const got = await port.jobs(repo, outcome.run.id);
  if (!got.ok) return [];
  const testJobs = got.value.filter((j) => j.conclusion === "failure" && !SUMMARY_JOBS.has(j.name)).slice(0, MAX_LOG_JOBS);
  const rows: string[] = [];
  for (const job of testJobs) {
    const log = await port.failedLog(repo, job.id);
    if (log.ok) rows.push(...failLogExcerpt(log.value));
  }
  return rows;
}
