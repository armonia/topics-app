/**
 * THE COUNTS INSIDE THE LOG OF "e2e screens". That job runs the touched specs
 * with `continue-on-error`, so its green mark hides failed tests: the reviewer
 * reads the Playwright summary of its log instead.
 */
import { stripVTControlCharacters } from "node:util";
import { githubPort, type GithubPort } from "./ci-evidence";

export type ScreensReading =
  /** No such job on the commit, skipped, or it had no spec to run. */
  | { kind: "none" }
  | { kind: "running" }
  | { kind: "unreadable"; why: string }
  | { kind: "counted"; passed: number; failed: number; flaky: number; failures: string[] };

const JOB = /^e2e screens( \(pull request\))?$/;
const STAMP = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z /;

/** The Playwright `line` summaries of a job log, summed: the specs can run in more than one batch. */
export function parseScreensLog(log: string): Extract<ScreensReading, { kind: "none" | "counted" | "unreadable" }> {
  const counts = { passed: 0, failed: 0, flaky: 0 };
  const failures = new Set<string>();
  let summaries = 0;
  for (const raw of log.split(/\r?\n/)) {
    const line = stripVTControlCharacters(raw).replace(STAMP, "");
    const count = /^\s{2}(\d+) (passed|failed|flaky)\b/.exec(line);
    if (count) { counts[count[2] as keyof typeof counts] += Number(count[1]); summaries += 1; continue; }
    const failure = /^\s+(?:\d+\) )?\[[^\]]+\] › (\S+?):\d+:\d+ › (.+?)\s*─*$/.exec(line);
    if (failure) failures.add(`${failure[1]} › ${failure[2]}`);
  }
  if (summaries > 0) return { kind: "counted", ...counts, failures: [...failures].sort().slice(0, 20) };
  if (/Nothing to run here|No touched spec/i.test(log)) return { kind: "none" };
  return { kind: "unreadable", why: "the log carries no count of passed or failed tests" };
}

export async function readE2eScreens(
  repoPath: string,
  commit: string,
  run: (argv: string[], cwd: string) => Promise<{ code: number; out: string; err: string }>,
  port: Pick<GithubPort, "repo" | "runs" | "jobs"> = githubPort(),
): Promise<ScreensReading> {
  const origin = await run(["git", "remote", "get-url", "origin"], repoPath);
  if (origin.code !== 0 || !/github\.com/i.test(origin.out)) return { kind: "none" };
  const repo = await port.repo(repoPath);
  if (!repo.ok) return { kind: "unreadable", why: repo.error };
  const runs = await port.runs(repo.value, commit);
  if (!runs.ok) return { kind: "unreadable", why: runs.error };
  // The newest run of each workflow: an older one was superseded.
  const latest = new Map<string, number>();
  for (const r of runs.value) latest.set(r.path, Math.max(latest.get(r.path) ?? 0, r.id));
  for (const id of latest.values()) {
    const jobs = await port.jobs(repo.value, id);
    if (!jobs.ok) return { kind: "unreadable", why: jobs.error };
    const job = jobs.value.find((j) => JOB.test(j.name));
    if (!job) continue;
    if (job.status !== "completed") return { kind: "running" };
    if (job.conclusion === "skipped") return { kind: "none" };
    const log = await run(["gh", "api", `repos/${repo.value}/actions/jobs/${job.id}/logs`], repoPath);
    return log.code === 0 ? parseScreensLog(log.out) : { kind: "unreadable", why: "GitHub did not give the log" };
  }
  return { kind: "none" };
}
