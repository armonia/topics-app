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
 *   --bar  exit 1 when job wait p50 > 2 min, job wait p90 > 10 min or PR verdict p50 > 15 min;
 *          also prints the PR verdict p50 against the 3 min target, which does not gate
 *
 * The text output also says where a PR verdict's minutes go: for each job of the PR runs, when it ends
 * (minutes from the run's creation, p50), how long it waited and how long it ran. The job that ends last
 * is the one holding the verdict.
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
  /** PR runs only, latest-ending job first: what holds the verdict. */
  prPath: PathStep[];
};

export type PathStep = { job: string; n: number; endP50: number; waitP50: number; execP50: number };

/** Matrix legs and shards are one job: "e2e (chromium, 2/6)" and "unit 3/8" read as "e2e" and "unit". */
export function jobKey(name: string): string {
  return name.replace(/\s*\(.*\)\s*$/, "").replace(/\s+\d+\/\d+$/, "").trim();
}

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
  const path = new Map<string, { end: number[]; wait: number[]; exec: number[] }>();
  let red = 0;
  for (const r of runs) {
    if (r.event !== "pull_request" || r.status !== "completed" || r.conclusion === "cancelled") continue;
    const own = ran.filter((j) => j.run === r.id);
    if (own.length === 0) continue;
    verdicts.push((Math.max(...own.map((j) => j.done!)) - r.created) / MIN);
    if (r.conclusion === "failure") red++;
    for (const j of own) {
      const k = jobKey(j.name);
      const p = path.get(k) ?? { end: [], wait: [], exec: [] };
      p.end.push((j.done! - r.created) / MIN);
      p.wait.push((j.started! - j.created) / MIN);
      p.exec.push((j.done! - j.started!) / MIN);
      path.set(k, p);
    }
  }
  const prPath = [...path].map(([job, p]) => ({ job, n: p.end.length, endP50: round(rankValue(p.end, 0.5)), waitP50: round(rankValue(p.wait, 0.5)), execP50: round(rankValue(p.exec, 0.5)) })).sort((a, b) => b.endP50 - a.endP50);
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
    prPath,
  };
}

/**
 * The bar every CI speed change is measured against. The waits were sized in ci-elastic-capacity for the
 * capacity Attilio chose on 10/12 (GitHub's free slots, the Hetzner node and his PC, nothing paid): a queue
 * that drains between bursts. The verdict gate is the alarm's 15 min (was 25). 3 min is the target of card
 * e76100eb, measured and printed but not gating: the PR path cannot reach it as built (17/12, 6 h: changes
 * ends at 1.4 min, gates runs 3.5 min after it, a unit shard 4.1 min), so it takes shorter jobs, not a
 * tighter number here.
 */
export const BAR_VERDICT_P50_MIN = 15;
export const TARGET_VERDICT_P50_MIN = 3;
export function targetLine(r: Report): string {
  if (r.prVerdictP50 === null) return `TARGET: PR verdict p50 not measured (target ${TARGET_VERDICT_P50_MIN} min)`;
  const gap = round(r.prVerdictP50 - TARGET_VERDICT_P50_MIN);
  return `TARGET: PR verdict p50 ${r.prVerdictP50} min, target ${TARGET_VERDICT_P50_MIN} min, ${gap > 0 ? `${gap} min over` : "met"}`;
}
export function barFailures(r: Report): string[] {
  const out: string[] = [];
  if (!(r.waitP50 <= 2)) out.push(`job wait p50 ${r.waitP50} min > 2`);
  if (!(r.waitP90 <= 10)) out.push(`job wait p90 ${r.waitP90} min > 10`);
  if (r.prVerdictP50 === null || !(r.prVerdictP50 <= BAR_VERDICT_P50_MIN)) out.push(`PR verdict p50 ${r.prVerdictP50} min > ${BAR_VERDICT_P50_MIN}`);
  return out;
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
    if (r.prPath.length) {
      console.log("PR runs, where the verdict's minutes go (p50, minutes; ends = from the run's creation):");
      for (const p of r.prPath.slice(0, 12)) console.log(`  ${p.job.padEnd(28)} ends ${String(p.endP50).padStart(5)}  waits ${String(p.waitP50).padStart(4)}  runs ${String(p.execP50).padStart(4)}  (${p.n} jobs)`);
    }
  }
  if (argv.includes("--alarm")) {
    const fails = alarmFailures(r);
    for (const f of fails) console.error(`ALARM: ${f}`);
    process.exit(fails.length ? 1 : 0);
  }
  if (argv.includes("--bar")) {
    const fails = barFailures(r);
    console.error(targetLine(r));
    for (const f of fails) console.error(`BAR: ${f}`);
    process.exit(fails.length ? 1 : 0);
  }
}
