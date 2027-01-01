#!/usr/bin/env bun
/**
 * MAIN JUDGES ITS TIP, AND THE COMMITS A BURST LEFT BEHIND INHERIT THAT VERDICT.
 *
 * WHY. Every push to main started a full CI run (one concurrency group per SHA,
 * see the comment on `concurrency:` in ci.yml: a shared group evicted 37 commits
 * on 27/08 and nobody judged them). On 10/12 main had up to 7 pushes an hour and
 * each full run is ~20 jobs: 20 runs stood in the queue at 09:25 in front of the
 * pull requests, and a PR job waited 8-12 minutes (median) before it started.
 *
 * WHAT. A push run whose commit is no longer the tip of main when its `changes`
 * job starts is SUPERSEDED: it leaves the commit status `ci/superseded` =
 * pending and CANCELS ITSELF, so the run concludes `cancelled`, never `success`.
 * The run of the newer tip is a full one (its previous commit is not
 * green-in-full, see `previousPushIsGreen` in ci-changes.ts), and when it ends
 * it writes its verdict into `ci/superseded` of every commit below it that was
 * waiting. Nothing is evicted, every SHA gets a verdict: its own run's, or the
 * one of the full run whose tree contains it.
 *
 * AN INHERITED GREEN IS NOT A TESTED GREEN. A commit in the middle of a burst
 * may be broken and fixed by the next one: the tip's green says nothing about
 * it. So the inherited `success` reads "untested, non-blocking" and no reader
 * takes it as tested: the run of that SHA is `cancelled` (release-gate,
 * main-ci-watch, previousPushIsGreen and topics-pr-in-produzione all read the
 * run or its check runs, never this status). An inherited `failure` is plain:
 * the bisect starts from there.
 *
 * LATE MARK. A commit marked after its tip's run already wrote the inherited
 * verdicts would stay pending for ever, so `check` reads the tip after the mark
 * lands and settles the commit itself when the tip is already judged
 * (`settleLate`).
 *
 * WHY THIS IS SAFE FOR THE RELEASE. auto-bump ships only the tip of main (below
 * its [skip ci] commits) and only when the CI run of that very SHA is green. A
 * tip is never superseded by definition, and the "tip" here is computed with the
 * same [skip ci] rule, so a commit with only [skip ci] commits on top of it runs
 * in full, as auto-bump needs. A superseded run is green but empty, so
 * ci-changes.ts refuses it as the base of its induction (it would otherwise skip
 * jobs on top of a tree nobody tested).
 *
 * ANY DOUBT RUNS EVERYTHING. An API that fails, a SHA not on the first-parent
 * chain of main (force push), a missing token: not superseded, full run.
 *
 * HOW IT IS CALLED (ci.yml):
 *   bun run scripts/ci-supersede.ts check   --sha S   prints superseded=true|false (and the tip)
 *   bun run scripts/ci-supersede.ts inherit --sha S --needs '<toJSON(needs)>' --url U
 *   bun run scripts/ci-supersede.ts queue-proof --sha S   prints proven=true|false (and run=<id> when true)
 *
 * THE QUEUE ALREADY JUDGED THIS SHA. With the merge queue main moves to the very
 * commit a merge_group run tested (gh-readonly-queue/main/pr-N-<sha> becomes main,
 * same SHA). `queue-proof` answers proven=true only when a merge_group run of ci.yml
 * on exactly that SHA has its `verdict` job green, in some attempt, and no attempt
 * with `verdict` red. The run conclusion is not enough: the job is the required check.
 * Any doubt or API failure answers false, and main runs the full suite.
 * `run` is that merge_group run: the push runs no test, so `living-doc` publishes the
 * reports that run left.
 */
import { appendFileSync } from "node:fs";

export const CONTEXT = "ci/superseded";
const API = "https://api.github.com";

export type Commit = { sha: string; message: string; parent: string | null };
export type Reply = { ok: boolean; json(): Promise<unknown> };
export type Fetcher = (url: string, init: { method?: string; headers: Record<string, string>; body?: string }) => Promise<Reply>;

/** The same markers GitHub honours, and the same rule auto-bump.yml applies. */
export function isSkipCi(message: string): boolean {
  return /\[(skip ci|ci skip|no ci|skip actions|actions skip)\]/i.test(message);
}

/** The commit CI must judge for `chain` (first parent order, tip first): the first one without [skip ci]. */
export function measuredTip(chain: readonly Commit[]): string | null {
  for (const c of chain.slice(0, 20)) if (!isSkipCi(c.message)) return c.sha;
  return null;
}

/** The tip that supersedes `sha`, or null when `sha` IS the measured tip or is not on the chain. */
export function supersededBy(sha: string, chain: readonly Commit[]): string | null {
  const tip = measuredTip(chain);
  if (!tip || tip === sha) return null;
  return chain.some((c) => c.sha === sha) ? tip : null;
}

/**
 * The commits below `sha` whose verdict this run carries. A pending mark names the
 * tip that superseded it; that tip may itself have been superseded before its run
 * started, so the verdict flows down the chain: `sha` carries every commit marked
 * by `sha` or by a commit `sha` already carries. Walking newest to oldest is enough,
 * because a commit is always superseded by a newer one. A full run in between
 * (no mark) does not stop the walk: an older commit may still name a newer tip.
 */
export function inheritTargets(sha: string, chain: readonly Commit[], supersededByOf: (sha: string) => string | null, depth = 50): string[] {
  const at = chain.findIndex((c) => c.sha === sha);
  if (at < 0) return [];
  const carried = new Set([sha]);
  const out: string[] = [];
  for (const c of chain.slice(at + 1, at + 1 + depth)) {
    const by = supersededByOf(c.sha);
    if (by && carried.has(by)) {
      carried.add(c.sha);
      out.push(c.sha);
    }
  }
  return out;
}

const MARK = /^superseded by ([0-9a-f]{40})/;

export type State = "success" | "failure";
type Need = { result?: string; outputs?: Record<string, string> };

/**
 * The verdict of a full run from the `needs` of its inherit job: green only when no need
 * failed or was cancelled. A skip is green: the inherit job needs EVERY blocking job of
 * ci.yml (the test "inherit-verdict needs every blocking job" fails otherwise), so a job
 * skipped because a need upstream went red carries that red in its upstream, and every
 * other skip is one ci.yml chose (a proven tree, a scope `changes` turned off, a
 * pull-request-only job). The ONE verdict: the inherit job writes it on the tip too
 * (VERDICT_CONTEXT), and a late mark reads it from there (tipVerdict), never recomputes it.
 */
export function runVerdict(needs: Record<string, Need>): State {
  const entries = Object.values(needs);
  if (!entries.length || needs.changes?.result !== "success") return "failure";
  return entries.every((n) => n.result === "success" || n.result === "skipped") ? "success" : "failure";
}

/** The machines of ours `hcloud` places the e2e shards on: the two repository variables its `if` reads. */
export type Machines = { permanentNode: boolean; pc: boolean };
export const machinesOf = (env: Record<string, string | undefined>): Machines => ({ permanentNode: (env.PERMANENT_NODE_CI || "1") !== "0", pc: env.PC_CI === "1" });

/**
 * The blocking jobs ci.yml makes run for this event and this answer of `changes`. A `needs` cannot say
 * "this one had to run", so a skip of one of these is read here as a job that never started: a broken
 * `if` would otherwise be green, and the queue would land a tree nobody measured. Any other skip is one
 * ci.yml chose. Each line says what the `if` of the job says: scripts/ci-supersede.test.ts compares the two.
 */
export function mustRun(needs: Record<string, Need>, event: string, machines: Machines): string[] {
  const answer = needs.changes?.outputs ?? {};
  const pr = event === "pull_request";
  const unjudged = answer.proven !== "true";
  const e2eTier = !pr || answer.e2e_full === "true";
  const jobs: Record<string, boolean> = {
    changes: true,
    unit: unjudged,
    gates: unjudged,
    check: unjudged,
    "pr-guards": unjudged && pr,
    "gates-2": !pr,
    "ink-budget": pr,
    "quarantine-cap": event === "push",
    "process-groups": answer.process_groups !== "false",
    // The queue builds the desktop whatever `changes` answers.
    tauri: !pr && (event === "merge_group" || answer.tauri !== "false"),
    "prepare-e2e": e2eTier,
    e2e: e2eTier,
    hcloud: !pr && answer.e2e !== "false" && (machines.permanentNode || machines.pc),
  };
  return Object.keys(jobs).filter((job) => jobs[job]);
}

const neverStarted = (needs: Record<string, Need>, event: string, machines: Machines): string[] =>
  mustRun(needs, event, machines).filter((job) => needs[job]?.result === "skipped");

/**
 * The required `verdict` of a pull request or a merge group: runVerdict, and every job of mustRun
 * must have started.
 */
export function eventVerdict(needs: Record<string, Need>, event: string, machines: Machines = machinesOf(process.env)): { state: State; red: string[] } {
  const red = Object.entries(needs).filter(([, n]) => n.result !== "success" && n.result !== "skipped").map(([name]) => name);
  for (const job of neverStarted(needs, event, machines)) red.push(`${job} (skipped on ${event})`);
  const state = runVerdict(needs) === "success" && !red.length ? "success" : "failure";
  return { state, red };
}

/**
 * GitHub gives up on a macOS job it cannot place after ~15 min and cancels it with the
 * annotation below (run 49310332852, tauri; run 49291379970, process-groups; 14/12). That
 * is GitHub's arm64 capacity, not the tree: on a merge group such a leg is not a red, and
 * the push of main runs it again (ci-rerun-starved). Only a cancelled macOS leg with no
 * runner, no step and that annotation counts, or one frozen in setup (below); a human cancel or a leg that ran a test stays red.
 */
export const NOT_ACQUIRED = "was not acquired by Runner";
export type RunJob = { id: number; name: string; conclusion: string | null; runner_name?: string | null; steps?: unknown[] };

/**
 * A macOS machine that froze while it was being set up: run 51471407320 (24/12), "Setup Node" ran 20
 * minutes past its own 4 minute ceiling and the job was cut at its limit. No command of ours had
 * started, so it says nothing about the tree, exactly like a leg that never got a runner.
 */
export const JOB_TIMEOUT = "exceeded the maximum execution time";
const SETUP_STEP = /^(Set up job|Run actions\/checkout|Setup (Bun|Node))/;
type JobStep = { name?: string; conclusion?: string | null; started_at?: string | null };

function frozeInSetup(j: RunJob, notes: string[]): boolean {
  const started = ((j.steps ?? []) as JobStep[]).filter((s) => s.started_at);
  return started.length > 0 && notes.some((m) => m.includes(JOB_TIMEOUT)) && started.every((s) => SETUP_STEP.test(s.name ?? "") && s.conclusion !== "failure");
}

export function starvedMacosJobs(jobs: RunJob[], annotationsOf: (id: number) => string[]): string[] {
  return jobs
    .filter((j) => /\(macos-[^)]*\)$/.test(j.name) && j.conclusion === "cancelled")
    .filter((j) => {
      const notes = annotationsOf(j.id);
      const neverPlaced = !j.runner_name && !(j.steps ?? []).length && notes.some((m) => m.includes(NOT_ACQUIRED));
      return neverPlaced || frozeInSetup(j, notes);
    })
    .map((j) => j.name);
}

/**
 * A need GitHub cancelled. A matrix job whose macOS leg was never placed can reach `needs`
 * as `abandoned` instead of `cancelled` (run 49336027505, process-groups, 14/12): both
 * mean "did not finish"; the four signals on the leg still decide.
 */
export const cancelledNeed = (n: Need): boolean => n.result === "cancelled" || n.result === "abandoned";

/** The merge group verdict once starved macOS legs are set aside: a need is forgiven only when every cancelled leg of it is starved. */
export function forgiveStarved(needs: Record<string, Need>, jobs: RunJob[], starved: string[]): Record<string, Need> {
  const out = { ...needs };
  for (const [name, n] of Object.entries(needs)) {
    if (!cancelledNeed(n)) continue;
    const legs = jobs.filter((j) => j.name === name || j.name.startsWith(`${name} (`));
    const bad = legs.filter((j) => j.conclusion !== "success" && j.conclusion !== "skipped");
    if (bad.length && bad.every((j) => starved.includes(j.name))) out[name] = { ...n, result: "success" };
  }
  return out;
}

async function runJobs(repo: string, runId: string, token: string, fetcher: Fetcher): Promise<{ jobs: RunJob[]; notes: Map<number, string[]> }> {
  const res = await fetcher(`${API}/repos/${repo}/actions/runs/${runId}/jobs?filter=latest&per_page=100`, { headers: headers(token) });
  if (!res.ok) throw new Error("jobs of the run unreadable");
  const jobs = ((await res.json()) as { jobs?: RunJob[] }).jobs ?? [];
  const notes = new Map<number, string[]>();
  for (const j of jobs.filter((j) => j.conclusion === "cancelled" && /\(macos-/.test(j.name))) {
    const r = await fetcher(`${API}/repos/${repo}/check-runs/${j.id}/annotations`, { headers: headers(token) });
    notes.set(j.id, r.ok ? ((await r.json()) as Array<{ message?: string }>).map((a) => a.message ?? "") : []);
  }
  return { jobs, notes };
}

/** The status the inherit job of a full run writes on its own SHA: runVerdict, for late marks. */
export const VERDICT_CONTEXT = "ci/tip-verdict";

/** The `ci/superseded` description for a verdict a commit inherits from `tip`. */
export function inheritedDescription(state: State, tip: string): string {
  return state === "success"
    ? `untested, non-blocking: judged with ${tip.slice(0, 9)}`
    : `red: the run of ${tip.slice(0, 9)} that carries it failed, bisect from here`;
}

const headers = (token: string) => ({ Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" });

/** The first-parent chain of main, tip first, at most 100 commits. Null on any API failure. */
export async function mainChain(repo: string, token: string, fetcher: Fetcher): Promise<Commit[] | null> {
  const res = await fetcher(`${API}/repos/${repo}/commits?sha=main&per_page=100`, { headers: headers(token) });
  if (!res.ok) return null;
  const list = (await res.json()) as { sha: string; commit: { message: string }; parents: { sha: string }[] }[];
  const bySha = new Map(list.map((c) => [c.sha, c]));
  const chain: Commit[] = [];
  let cur: (typeof list)[number] | undefined = list[0];
  while (cur) {
    const parent: string | null = cur.parents[0]?.sha ?? null;
    chain.push({ sha: cur.sha, message: cur.commit.message, parent });
    cur = parent ? bySha.get(parent) : undefined;
  }
  return chain;
}

/** The tip a still-pending `ci/superseded` on `sha` names, or null (no mark, already judged, API failure). */
export async function pendingSuperseder(repo: string, sha: string, token: string, fetcher: Fetcher): Promise<string | null> {
  const res = await fetcher(`${API}/repos/${repo}/commits/${sha}/statuses?per_page=100`, { headers: headers(token) });
  if (!res.ok) return null;
  const list = (await res.json()) as { context: string; state: string; description?: string | null }[];
  const latest = list.find((s) => s.context === CONTEXT); // newest first
  if (latest?.state !== "pending") return null;
  return MARK.exec(latest.description ?? "")?.[1] ?? null;
}

type RunInfo = { id: number; status?: string; conclusion?: string | null; event?: string; head_branch?: string };

/** The newest push run of ci.yml on main for `sha`, or null. */
async function pushRun(repo: string, sha: string, token: string, fetcher: Fetcher): Promise<RunInfo | null> {
  const res = await fetcher(`${API}/repos/${repo}/actions/workflows/ci.yml/runs?head_sha=${sha}&event=push&per_page=20`, { headers: headers(token) });
  if (!res.ok) return null;
  const runs = ((await res.json()) as { workflow_runs?: RunInfo[] }).workflow_runs ?? [];
  return runs.find((r) => r.event === "push" && r.head_branch === "main") ?? null;
}

/** True once the inherit job of `run` has left the queue: it may already have read the marks. */
async function inheritStarted(repo: string, run: RunInfo, token: string, fetcher: Fetcher): Promise<boolean> {
  const res = await fetcher(`${API}/repos/${repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`, { headers: headers(token) });
  if (!res.ok) return true; // unreadable: assume the worst and wait for the run
  const jobs = ((await res.json()) as { jobs?: { name?: string; status?: string }[] }).jobs ?? [];
  const job = jobs.find((j) => j.name === "inherited verdict");
  return !!job && job.status !== "queued" && job.status !== "waiting" && job.status !== "pending";
}

type Job = { name?: string; conclusion?: string | null };

/** The merge_group run of ci.yml on exactly `sha` with a green `verdict` job; null when there is none, or one is red. */
export async function queueProofRun(repo: string, sha: string, token: string, fetcher: Fetcher): Promise<number | null> {
  if (!/^[0-9a-f]{40}$/.test(sha)) return null;
  const res = await fetcher(`${API}/repos/${repo}/actions/workflows/ci.yml/runs?head_sha=${sha}&event=merge_group&per_page=20`, { headers: headers(token) });
  if (!res.ok) return null;
  const runs = (((await res.json()) as { workflow_runs?: (RunInfo & { head_sha?: string })[] }).workflow_runs ?? []).filter((r) => r.event === "merge_group" && r.head_sha === sha);
  let green: number | null = null;
  for (const run of runs) {
    // filter=all: every attempt, so a red attempt re-run green still counts as doubt.
    const jr = await fetcher(`${API}/repos/${repo}/actions/runs/${run.id}/jobs?filter=all&per_page=100`, { headers: headers(token) });
    if (!jr.ok) return null;
    const verdicts = (((await jr.json()) as { jobs?: Job[] }).jobs ?? []).filter((j) => j.name === "verdict");
    if (verdicts.some((j) => j.conclusion === "failure")) return null;
    if (verdicts.some((j) => j.conclusion === "success")) green ??= run.id;
  }
  return green;
}

/** True when the merge queue already judged `sha` green. */
export async function queueProof(repo: string, sha: string, token: string, fetcher: Fetcher): Promise<boolean> {
  return (await queueProofRun(repo, sha, token, fetcher)) !== null;
}

export type Settle = { state: State } | { next: string } | null;

/**
 * What `tip` already says about the commits it superseded: its own final
 * `ci/superseded` (it was superseded and judged), a newer tip it is waiting for,
 * or the conclusion of its full run once that run is past its inherit job.
 * Null: the tip's inherit has not run yet, so it will pick the mark up itself.
 */
export async function tipVerdict(repo: string, tip: string, token: string, fetcher: Fetcher, sleep: (ms: number) => Promise<void>, polls = 15): Promise<Settle> {
  const res = await fetcher(`${API}/repos/${repo}/commits/${tip}/statuses?per_page=100`, { headers: headers(token) });
  if (res.ok) {
    const own = ((await res.json()) as { context: string; state: string; description?: string | null }[]).find((s) => s.context === CONTEXT);
    if (own?.state === "pending") {
      const next = MARK.exec(own.description ?? "")?.[1];
      return next ? { next } : null;
    }
    if (own?.state === "success" || own?.state === "failure") return { state: own.state };
  }
  for (let i = 0; i <= polls; i++) {
    const verdict = await ownVerdict(repo, tip, token, fetcher);
    if (verdict) return { state: verdict };
    const run = await pushRun(repo, tip, token, fetcher);
    if (!run) return null;
    if (run.status === "completed") {
      // No verdict written: the inherit job could not run (changes red) or could not write.
      // A failed run is red. Anything else (cancelled, success without a verdict) stays
      // pending and visible: a cancelled run is never green.
      return run.conclusion === "failure" ? { state: "failure" } : null;
    }
    if (!(await inheritStarted(repo, run, token, fetcher))) return null;
    if (i < polls) await sleep(20_000);
  }
  return null;
}

/** The runVerdict the inherit job of `tip` wrote on it, or null. */
async function ownVerdict(repo: string, tip: string, token: string, fetcher: Fetcher): Promise<State | null> {
  const res = await fetcher(`${API}/repos/${repo}/commits/${tip}/statuses?per_page=100`, { headers: headers(token) });
  if (!res.ok) return null;
  const v = ((await res.json()) as { context: string; state: string }[]).find((s) => s.context === VERDICT_CONTEXT);
  return v?.state === "success" || v?.state === "failure" ? v.state : null;
}

/**
 * Settles `sha` right after its mark landed when `tip` was judged before it:
 * follows a tip that was itself superseded (at most 5 hops, re-marking `sha`
 * so the newer tip's inherit finds it) and writes the verdict when there is one.
 */
export async function settleLate(repo: string, sha: string, tip: string, token: string, fetcher: Fetcher, url: string, sleep: (ms: number) => Promise<void>): Promise<State | null> {
  let cur = tip;
  for (let hop = 0; hop < 5; hop++) {
    const v = await tipVerdict(repo, cur, token, fetcher, sleep);
    if (!v) return null;
    if ("state" in v) {
      await setStatus(repo, sha, token, fetcher, v.state, inheritedDescription(v.state, cur), url);
      return v.state;
    }
    cur = v.next;
    await setStatus(repo, sha, token, fetcher, "pending", `superseded by ${cur}: its run carries this verdict`, url);
  }
  return null;
}

async function setStatus(repo: string, sha: string, token: string, fetcher: Fetcher, state: string, description: string, url: string, context = CONTEXT): Promise<boolean> {
  const res = await fetcher(`${API}/repos/${repo}/statuses/${sha}`, {
    method: "POST",
    headers: headers(token),
    body: JSON.stringify({ state, context, description: description.slice(0, 140), target_url: url || undefined }),
  });
  return res.ok;
}

function arg(argv: string[], name: string): string {
  const i = argv.indexOf(name);
  return i >= 0 ? (argv[i + 1] ?? "") : "";
}

/** The `needs` context of a job as JSON; unreadable is no job at all, which runVerdict calls red. */
function parseNeeds(json: string): Record<string, Need> {
  try {
    return JSON.parse(json || "{}") as Record<string, Need>;
  } catch {
    return {};
  }
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function main(argv: string[], fetcher: Fetcher = fetch as unknown as Fetcher, sleep: (ms: number) => Promise<void> = wait): Promise<number> {
  const repo = process.env.GITHUB_REPOSITORY ?? "";
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? "";
  const sha = arg(argv, "--sha");
  const url = arg(argv, "--url");
  const out = (line: string) => {
    console.log(line);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${line}\n`);
  };
  if (argv[0] === "queue-proof") {
    const run = repo && token && sha ? await queueProofRun(repo, sha, token, fetcher).catch(() => null) : null;
    out(`proven=${run !== null}`);
    if (run !== null) out(`run=${run}`);
    return 0;
  }

  const chain = repo && token && sha ? await mainChain(repo, token, fetcher).catch(() => null) : null;

  if (argv[0] === "check") {
    const tip = chain ? supersededBy(sha, chain) : null;
    if (!tip) {
      out("superseded=false");
      return 0;
    }
    // The mark must land before the run skips anything: without it the newer run would not know to inherit.
    const marked = await setStatus(repo, sha, token, fetcher, "pending", `superseded by ${tip}: its run carries this verdict`, url).catch(() => false);
    out(`superseded=${marked}`);
    out(`tip=${tip}`);
    if (marked) {
      const settled = await settleLate(repo, sha, tip, token, fetcher, url, sleep).catch(() => null);
      if (settled) console.log(`late mark: ${tip.slice(0, 9)} was already judged, inherited ${settled}`);
    }
    return 0;
  }

  // The required check of pull requests and merge groups (ci.yml `verdict`): the exit code is the verdict. Network only
  // on a merge group with a cancelled need, to tell a macOS leg GitHub never placed from a real cancel.
  if (argv[0] === "verdict") {
    let needs = parseNeeds(arg(argv, "--needs"));
    const event = arg(argv, "--event");
    const runId = process.env.GITHUB_RUN_ID ?? "";
    if (event === "merge_group" && repo && token && runId && Object.values(needs).some(cancelledNeed)) {
      const run = await runJobs(repo, runId, token, fetcher).catch(() => null);
      const starved = run ? starvedMacosJobs(run.jobs, (id) => run.notes.get(id) ?? []) : [];
      for (const name of starved) {
        const line = `${name}: SKIPPED, NOT GREEN. GitHub gave it no working macOS runner and it was cancelled; not a red of this group, the push of main runs it again`;
        console.log(`::warning title=macOS leg skipped, no runner::${line}`);
        if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- ⚠️ ${line}\n`);
      }
      if (run) needs = forgiveStarved(needs, run.jobs, starved);
    }
    const { state, red } = eventVerdict(needs, event);
    for (const [name, n] of Object.entries(needs)) console.log(`${name}: ${n.result}`);
    console.log(state === "success" ? "verdict: green" : `verdict: red (${red.join(", ") || "changes did not succeed"})`);
    return state === "success" ? 0 : 1;
  }

  if (argv[0] === "inherit") {
    const needs = parseNeeds(arg(argv, "--needs"));
    // Only a push inherits: a job it had to run and skipped is a red for the commits below too.
    const state = neverStarted(needs, "push", machinesOf(process.env)).length ? "failure" : runVerdict(needs);
    // On the tip itself first: a commit marked late reads this, the same verdict its siblings got.
    await setStatus(repo, sha, token, fetcher, state, `verdict of this full run, inherited by the commits it superseded`, url, VERDICT_CONTEXT).catch(() => false);
    if (!chain) {
      console.log("::warning title=Inherited verdict::main is unreadable: the superseded commits below keep a pending ci/superseded");
      return 0;
    }
    const at = chain.findIndex((x) => x.sha === sha);
    const marks = new Map<string, string | null>();
    // At most 50 commits, and stop after 5 unmarked in a row: a burst is contiguous, and
    // GITHUB_TOKEN has 1000 requests an hour for the whole repository.
    let unmarked = 0;
    if (at >= 0)
      for (const c of chain.slice(at + 1, at + 51)) {
        const by = await pendingSuperseder(repo, c.sha, token, fetcher).catch(() => null);
        marks.set(c.sha, by);
        unmarked = by ? 0 : unmarked + 1;
        if (unmarked >= 5) break;
      }
    const targets = inheritTargets(sha, chain, (s) => marks.get(s) ?? null);
    for (const t of targets) await setStatus(repo, t, token, fetcher, state, inheritedDescription(state, sha), url);
    console.log(`inherited ${state} on ${targets.length} superseded commit(s): ${targets.join(" ")}`);
    return 0;
  }
  console.error("usage: ci-supersede.ts check|inherit|verdict|queue-proof --sha S [--needs JSON] [--url U]");
  return 2;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
