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

/** The `(fail)` rows of a red job, read from its log; empty when the log cannot be read (the row keeps its link). */
export async function redLogRows(port: GithubPort, repo: string, outcome: Exclude<CiEvidence, { kind: "pending" }>): Promise<string[]> {
  if (outcome.kind !== "fail" || !port.failedLog) return [];
  const rows: string[] = [];
  for (const job of outcome.failed) {
    const got = await port.failedLog(repo, job.id);
    if (got.ok) rows.push(...failLogExcerpt(got.value));
  }
  return rows;
}
