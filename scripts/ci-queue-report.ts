#!/usr/bin/env bun
/**
 * scripts/ci-queue-report.ts - how long CI work waits for a machine, against how long it runs.
 *
 * WHY. On 10/12/2026 a pull request waited p50 68 min for its verdict while its jobs ran p50 2.2 min:
 * every job of the chain (placement, changes, prepare-e2e, e2e, check) queued 4-14 min first, and the
 * queue never emptied in 14 hours (p50 94 jobs waiting, 21.8 runners busy on average). Any cure to CI
 * speed is judged by these numbers, so they come from one script, measured the same way every time.
 *
 * WHAT IT COUNTS. Every job of the `CI` workflow created in the window. A job that never got a runner
 * (cancelled while queued) is queue, never execution: its "duration" is the wait GitHub reports.
 *
 * USAGE (needs `gh` logged in)
 *   bun run scripts/ci-queue-report.ts [--hours 24] [--json]
 *   --alarm  exit 1 when PR verdict p50 > 15 min (run hourly over 6 h by ci-slow-alarm.yml)
 *   --critical  per job name: how often it is the last job of a pull request run, with its wait and run time
 *   --bar  exit 1 when job wait p50 > 2 min, job wait p90 > 10 min or PR verdict p50 > 25 min
 */

const REPO = "armonia/topics-app";

export type Job = { run: number; name: string; conclusion: string | null; created: number; started: number | null; done: number | null; runner: string };
export type Run = { id: number; event: string; branch: string; conclusion: string | null; status: string; created: number };

export type Report = {
  hours: number;
  runs: number;
  jobsRun: number;
  waitP50: number;
  waitP90: number;
  execP50: number;
  busyAvg: number;
  queuedNeverStarted: number;
  prVerdictP50: number | null;
  prVerdictP90: number | null;
  prRunsRed: number;
  prRunsDone: number;
};

const MIN = 60_000;

export function rankValue(xs: number[], q: number): number {
  if (xs.length === 0) return Number.NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
}

const round = (n: number) => Math.round(n * 10) / 10;

/** Pure: the numbers of a window, from runs and jobs already fetched. */
export function report(runs: Run[], jobs: Job[], hours: number): Report {
  // A job with no runner never ran: the time between start and done is queue, not work.
  const ran = jobs.filter((j) => j.runner !== "" && j.started !== null && j.done !== null && j.done > j.started);
  const waits = ran.map((j) => (j.started! - j.created) / MIN);
  const execs = ran.map((j) => (j.done! - j.started!) / MIN);
  const busyMinutes = execs.reduce((a, b) => a + b, 0);

  const verdicts: number[] = [];
  let red = 0;
  for (const r of runs) {
    if (r.event !== "pull_request" || r.status !== "completed" || r.conclusion === "cancelled") continue;
    const own = ran.filter((j) => j.run === r.id);
    if (own.length === 0) continue;
    verdicts.push((Math.max(...own.map((j) => j.done!)) - r.created) / MIN);
    if (r.conclusion === "failure") red++;
  }
  return {
    hours,
    runs: runs.length,
    jobsRun: ran.length,
    waitP50: round(rankValue(waits, 0.5)),
    waitP90: round(rankValue(waits, 0.9)),
    execP50: round(rankValue(execs, 0.5)),
    busyAvg: round(busyMinutes / (hours * 60)),
    queuedNeverStarted: jobs.filter((j) => j.runner === "" && j.conclusion === "cancelled").length,
    prVerdictP50: verdicts.length ? round(rankValue(verdicts, 0.5)) : null,
    prVerdictP90: verdicts.length ? round(rankValue(verdicts, 0.9)) : null,
    prRunsRed: red,
    prRunsDone: verdicts.length,
  };
}

/**
 * The bar every CI speed change is measured against (openspec/changes/ci-elastic-capacity). Sized for the
 * capacity Attilio chose on 10/12 (GitHub's free slots, the Hetzner node and his PC, nothing paid): a queue
 * that drains between bursts, not one that is always empty.
 */
export function barFailures(r: Report): string[] {
  const out: string[] = [];
  if (!(r.waitP50 <= 2)) out.push(`job wait p50 ${r.waitP50} min > 2`);
  if (!(r.waitP90 <= 10)) out.push(`job wait p90 ${r.waitP90} min > 10`);
  if (r.prVerdictP50 === null || !(r.prVerdictP50 <= 25)) out.push(`PR verdict p50 ${r.prVerdictP50} min > 25`);
  return out;
}

/** Jobs that only wait for the others and report: they finish last by construction, so they say nothing. */
const AGGREGATORS = new Set(["verdict", "check", "unit"]);

export type CriticalRow = { name: string; last: number; waitP50: number; execP50: number };

/**
 * Pure: in each completed pull request run the job that finished last (the aggregators aside) decides the verdict. Rows are
 * grouped by job name (matrix shards folded: `unit (2)` is `unit`), so one sees whether the verdict is
 * lost waiting for a runner or running, and which job to shorten. Sorted by how often it was last.
 */
export function criticalPath(runs: Run[], jobs: Job[]): CriticalRow[] {
  const groups = new Map<string, { last: number; waits: number[]; execs: number[] }>();
  for (const r of runs) {
    if (r.event !== "pull_request" || r.status !== "completed" || r.conclusion === "cancelled") continue;
    const own = jobs.filter((j) => j.run === r.id && !AGGREGATORS.has(j.name) && j.runner !== "" && j.started !== null && j.done !== null && j.done > j.started);
    if (own.length === 0) continue;
    const lastJob = own.reduce((a, b) => (b.done! > a.done! ? b : a));
    const name = lastJob.name.replace(/ \(.*\)$/, "");
    const g = groups.get(name) ?? { last: 0, waits: [], execs: [] };
    g.last++;
    g.waits.push((lastJob.started! - lastJob.created) / MIN);
    g.execs.push((lastJob.done! - lastJob.started!) / MIN);
    groups.set(name, g);
  }
  return [...groups.entries()]
    .map(([name, g]) => ({ name, last: g.last, waitP50: round(rankValue(g.waits, 0.5)), execP50: round(rankValue(g.execs, 0.5)) }))
    .sort((a, b) => b.last - a.last);
}

/** Tripwire so slowness cannot creep back unseen: PR verdict p50 above this (minutes) over the window. */
export const ALARM_VERDICT_P50_MIN = 15;
export function alarmFailures(r: Report): string[] {
  if (r.prVerdictP50 === null) return [];
  return r.prVerdictP50 > ALARM_VERDICT_P50_MIN ? [`PR verdict p50 ${r.prVerdictP50} min > ${ALARM_VERDICT_P50_MIN}`] : [];
}

const ts = (s: string | null | undefined) => (s ? Date.parse(s) : null);

function gh(args: string[]): string {
  const p = Bun.spawnSync(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`gh ${args.join(" ")}: ${p.stderr.toString().trim()}`);
  return p.stdout.toString();
}

async function fetchWindow(hours: number): Promise<{ runs: Run[]; jobs: Job[] }> {
  const since = new Date(Date.now() - hours * 3600_000).toISOString().replace(/\.\d+Z$/, "Z");
  const raw = gh(["api", "--paginate", `repos/${REPO}/actions/runs?per_page=100&created=>=${since}`, "-q", '.workflow_runs[] | select(.name == "CI") | [.id, .event, .head_branch, .status, (.conclusion // ""), .created_at] | @tsv']);
  const runs: Run[] = raw.split("\n").filter(Boolean).map((l) => {
    const [id, event, branch, status, conclusion, created] = l.split("\t");
    return { id: Number(id), event: event!, branch: branch!, status: status!, conclusion: conclusion || null, created: Date.parse(created!) };
  });
  const jobs: Job[] = [];
  // Eight at a time: the jobs API is one call per run, and 300 runs one by one take minutes.
  for (let i = 0; i < runs.length; i += 8) {
    const batch = runs.slice(i, i + 8).map(async (r) => {
      const p = Bun.spawn(["gh", "api", `repos/${REPO}/actions/runs/${r.id}/jobs?per_page=100&filter=all`, "-q", ".jobs[] | [.name, (.conclusion // \"\"), .created_at, (.started_at // \"\"), (.completed_at // \"\"), (.runner_name // \"\")] | @tsv"], { stdout: "pipe", stderr: "ignore" });
      const text = await new Response(p.stdout).text();
      await p.exited;
      for (const l of text.split("\n").filter(Boolean)) {
        const [name, conclusion, created, started, done, runner] = l.split("\t");
        if (conclusion === "skipped") continue;
        jobs.push({ run: r.id, name: name!, conclusion: conclusion || null, created: ts(created)!, started: ts(started), done: ts(done), runner: runner ?? "" });
      }
    });
    await Promise.all(batch);
  }
  return { runs, jobs };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const hi = argv.indexOf("--hours");
  const hours = hi >= 0 ? Number(argv[hi + 1]) : 24;
  const { runs, jobs } = await fetchWindow(hours);
  const r = report(runs, jobs, hours);
  if (argv.includes("--json")) console.log(JSON.stringify(r));
  else {
    console.log(`CI, last ${hours} h: ${r.runs} runs, ${r.jobsRun} jobs run, ${r.queuedNeverStarted} cancelled before getting a runner`);
    console.log(`job wait p50 ${r.waitP50} min, p90 ${r.waitP90} min; job run p50 ${r.execP50} min; runners busy on average ${r.busyAvg}`);
    console.log(`PR verdict p50 ${r.prVerdictP50} min, p90 ${r.prVerdictP90} min; red ${r.prRunsRed} of ${r.prRunsDone}`);
  }
  if (argv.includes("--critical")) {
    for (const c of criticalPath(runs, jobs)) console.log(`last job ${String(c.last).padStart(3)}x  ${c.name}: wait p50 ${c.waitP50} min, run p50 ${c.execP50} min`);
  }
  if (argv.includes("--alarm")) {
    const fails = alarmFailures(r);
    for (const f of fails) console.error(`ALARM: ${f}`);
    process.exit(fails.length ? 1 : 0);
  }
  if (argv.includes("--bar")) {
    const fails = barFailures(r);
    for (const f of fails) console.error(`BAR: ${f}`);
    process.exit(fails.length ? 1 : 0);
  }
}
