#!/usr/bin/env bun
/**
 * THE QUARANTINE ALSO LEARNS FROM THE MERGE QUEUE, not only from main.
 *
 * WHY. On 26/12/2026 `scripts/ci-webview-deps-retry.test.ts` fell in 11 merge groups between 08:37Z
 * and 10:54Z, red on our own runners and unrelated to the pull requests in them. Main never saw it
 * first, so `ci-quarantine.ts` had nothing to learn from.
 *
 * WHAT IT DOES. It reads the finished `merge_group` runs of ci.yml it has not read yet and writes one
 * event per run (failed tests, runner, which diffs reach them). `ci-quarantine.ts update` turns them
 * into `queue` reds (rules: `applyQueueEvents`). A queue red is never retried or spared: the board
 * opens one repair card for it and holds the approved pull requests until the repair is on main.
 *
 * USAGE
 *   bun run scripts/ci-quarantine-queue.ts collect --repo owner/name --state q.json --out DIR [--hours 24]
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseState, type QueueSighting, type RunnerKind, type State } from "../shared/ci-quarantine.ts";
import { failedTestsOf } from "../server/services/approval-merge-group.ts";
import type { GithubJob } from "../server/services/ci-evidence.ts";
import { isSetupStep, stuckStep } from "../server/services/merge-queue-ejection.ts";
import { trimLog, type QueueEvent } from "./ci-quarantine-rules.ts";
import { graphFiles, isTestFile, pathLiterals, resolveSpecifier, specifiersOf } from "./test-touched.ts";

/** Changes that reach every test: what `test-touched.ts` answers with the whole suite. */
const EVERY_TEST = /^((client\/)?package\.json|(client\/)?bun\.lockb?|package-lock\.json|bunfig\.toml)$|(^|\/)tsconfig[^/]*\.json$|^tests\/setup\/|\.d\.ts$|^shared\/types[^/]*$|(^|\/)(vite|vitest|playwright)\.config\.[cm]?[jt]s$/;
/** An e2e spec drives the whole app: any change to the app reaches it, imported or not. */
const E2E_SPEC = /^tests\/e2e\/.*\.spec\.ts$/;
const APP_SOURCE = /^(client|server|shared|public|src-tauri)\/|^server\.ts$/;

export interface Tree { files: readonly string[]; read: (rel: string) => string }

/** Which of `tests` a diff of `changed` files reaches: itself, what it imports or names, or everything. */
export function reachedBy(tests: readonly string[], changed: readonly string[], tree: Tree): string[] {
  if (!tests.length || !changed.length) return [];
  if (changed.some((f) => EVERY_TEST.test(f))) return [...tests];
  const files = [...new Set([...tree.files, ...changed, ...tests])];
  const known = new Set(files);
  const diff = new Set(changed);
  // Walked from each test outwards, not the whole repository's graph: a collect asks this for every red run.
  const memo = new Map<string, string[]>();
  const depsOf = (file: string): string[] => {
    let deps = memo.get(file);
    if (deps) return deps;
    let text = "";
    if (/\.([cm]?[jt]sx?)$/.test(file)) try { text = tree.read(file); } catch { /* gone or new: no dependencies */ }
    deps = specifiersOf(text).map((spec) => resolveSpecifier(spec, file, (c) => known.has(c))).filter((t): t is string => !!t);
    if (text && isTestFile(file)) deps.push(...pathLiterals(text, files));
    memo.set(file, deps);
    return deps;
  };
  return tests.filter((test) => {
    if (E2E_SPEC.test(test) && changed.some((f) => APP_SOURCE.test(f) && !/\.(md|test\.tsx?)$/.test(f))) return true;
    const stack = [test];
    const seen = new Set<string>();
    while (stack.length) {
      const cur = stack.pop()!;
      if (seen.has(cur)) continue;
      seen.add(cur);
      if (diff.has(cur)) return true;
      stack.push(...depsOf(cur));
    }
    return false;
  });
}

export interface GroupRun { id: number; html_url: string; head_branch: string; head_sha: string; created_at: string; conclusion: string | null }
export interface GroupJob { id: number; name: string; conclusion: string | null; runner_name?: string | null; labels?: string[]; steps?: GithubJob["steps"] }

/** What the collector asks of GitHub and git. A read that fails throws: the run is read next time. */
export interface QueueSource {
  runs: () => Promise<GroupRun[]>;
  jobs: (runId: number) => Promise<GroupJob[]>;
  log: (jobId: number) => Promise<string>;
  pull: (pr: number) => Promise<{ files: string[]; commits: string[] }>;
  onMain: (sha: string) => boolean;
  tree: Tree;
  /** Commits on main since `since`, oldest first, with their files. */
  mainCommits: (since: string) => Array<{ at: string; files: string[] }>;
}

/** The jobs that only add up others: their log names no test of their own. */
const SUMMARY_JOBS = new Set(["unit", "check", "verdict", "living-doc"]);

const runnerKind = (job: GroupJob): RunnerKind =>
  job.labels?.some((l) => l.startsWith("pc-")) ? "pc" : /^GitHub Actions /.test(job.runner_name ?? "") ? "github-hosted" : "self-hosted";

/** A job the code made fail: a runner that was lost or fell while setting up is not this. */
function failedOnCode(job: GroupJob): boolean {
  const step = stuckStep(job as GithubJob);
  return !!step && (step.how === "failure" || step.how === "timed_out") && !isSetupStep(step.name);
}

/** The lines of a job log that speak of the failure of `test`, without timestamps. */
export function excerptOf(log: string, test: string): string {
  const lines = log.split("\n").map((l) => l.replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, "").trimEnd());
  const at = lines.findLastIndex((l) => l.includes(test));
  if (at < 0) return lines.filter(Boolean).slice(-20).join("\n");
  return lines.slice(Math.max(0, at - 25), at + 2).filter(Boolean).join("\n");
}

const GROUP_BRANCH = /^gh-readonly-queue\/.+\/pr-(\d+)-([0-9a-f]+)$/;

/** One event per finished group run not yet in the state, then one per queue red main has touched. */
export async function collect(state: State, source: QueueSource): Promise<QueueEvent[]> {
  const all = await source.runs();
  const byHead = new Map(all.map((r) => [r.head_sha, r]));
  const seen = new Set((state.queueRuns ?? []).map((r) => r.id));
  const pulls = new Map<number, Promise<{ files: string[]; commits: string[] }>>();
  const pull = (pr: number) => pulls.get(pr) ?? pulls.set(pr, source.pull(pr)).get(pr)!;
  /** The group's pull requests: its own, then down the stack until the base is on main. */
  const membersOf = (run: GroupRun): number[] => {
    const out: number[] = [];
    for (let cur: GroupRun | undefined = run; cur;) {
      const m = GROUP_BRANCH.exec(cur.head_branch);
      if (!m) break;
      out.push(Number(m[1]));
      const base: string = m[2]!;
      cur = source.onMain(base) ? undefined : byHead.get(base);
      // A base this window does not list, and not on main: unknown tree, no evidence.
      if (!cur && !source.onMain(base)) out.push(0);
    }
    return out;
  };
  const events: QueueEvent[] = [];
  const fresh = all
    .filter((r) => !seen.has(String(r.id)) && GROUP_BRANCH.test(r.head_branch) && (r.conclusion === "success" || r.conclusion === "failure"))
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
  for (const run of fresh) {
    try {
      const members = membersOf(run);
      const pr = members[0]!;
      const event: QueueEvent = { kind: "group", id: String(run.id), pr, at: run.created_at, url: run.html_url, green: run.conclusion === "success", members, commits: [], reds: [], reached: [], own: [] };
      if (run.conclusion === "failure") {
        const reds: QueueSighting[] = [];
        const unnamed: string[] = [];
        for (const job of await source.jobs(run.id)) {
          if ((job.conclusion !== "failure" && job.conclusion !== "timed_out") || SUMMARY_JOBS.has(job.name)) continue;
          const log = await source.log(job.id);
          const failed = new Set(failedTestsOf(log).map((t) => t.file));
          if (!failed.size && failedOnCode(job)) unnamed.push(job.name);
          for (const test of failed) {
            reds.push({ test, job: job.name, runner: job.runner_name ?? "?", runnerKind: runnerKind(job), log: trimLog(excerptOf(log, test)).slice(-1500) });
          }
        }
        event.reds = reds;
        if (unnamed.length) event.unnamed = unnamed;
        const tests = [...new Set(reds.map((r) => r.test))];
        if (tests.length) {
          const diffs = await Promise.all(members.filter(Boolean).map(pull));
          event.commits = [...new Set(diffs.flatMap((d) => d.commits))];
          // An unknown member (0) may be anything: it reaches every test.
          event.reached = members.includes(0) ? tests : reachedBy(tests, diffs.flatMap((d) => d.files), source.tree);
          event.own = reachedBy(tests, diffs[0]!.files, source.tree);
        }
      }
      events.push(event);
    } catch (err) {
      console.warn(`ci-quarantine-queue: run ${run.id} not read, next time: ${String(err)}`);
    }
  }
  for (const q of state.queue ?? []) {
    const touch = source.mainCommits(q.since).find((c) => reachedBy([q.id], c.files, source.tree).length);
    if (touch) events.push({ kind: "queue-changed", id: q.id, at: touch.at });
  }
  return events;
}

/** The real source: `gh api` for the runs, the checkout (main, full history) for the tree. */
function ghSource(repo: string, hours: number, cwd = process.cwd()): QueueSource {
  const run = (cmd: string, args: string[]): string => {
    const r = spawnSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")}: ${(r.stderr || "").trim().slice(0, 200)}`);
    return r.stdout;
  };
  const api = <T>(path: string): T => JSON.parse(run("gh", ["api", path])) as T;
  const pages = <T>(path: (page: number) => string, of: (body: unknown) => T[]): T[] => {
    const out: T[] = [];
    for (let page = 1; page <= 10; page++) {
      const got = of(api(path(page)));
      out.push(...got);
      if (got.length < 100) break;
    }
    return out;
  };
  const since = new Date(Date.now() - hours * 3_600_000).toISOString();
  return {
    runs: async () => pages<GroupRun>((p) => `repos/${repo}/actions/workflows/ci.yml/runs?event=merge_group&created=${encodeURIComponent(`>=${since}`)}&per_page=100&page=${p}`, (b) => (b as { workflow_runs: GroupRun[] }).workflow_runs),
    jobs: async (id) => api<{ jobs: GroupJob[] }>(`repos/${repo}/actions/runs/${id}/jobs?per_page=100`).jobs,
    log: async (id) => run("gh", ["api", `repos/${repo}/actions/jobs/${id}/logs`]),
    pull: async (pr) => ({
      files: pages<{ filename: string; previous_filename?: string }>((p) => `repos/${repo}/pulls/${pr}/files?per_page=100&page=${p}`, (b) => b as [])
        .flatMap((f) => (f.previous_filename ? [f.filename, f.previous_filename] : [f.filename])),
      commits: pages<{ sha: string }>((p) => `repos/${repo}/pulls/${pr}/commits?per_page=100&page=${p}`, (b) => b as []).map((c) => c.sha),
    }),
    onMain: (sha) => spawnSync("git", ["merge-base", "--is-ancestor", sha, "HEAD"], { cwd }).status === 0,
    tree: { files: graphFiles(cwd), read: (rel) => readFileSync(join(cwd, rel), "utf8") },
    mainCommits: (from) => run("git", ["log", "--reverse", "--first-parent", "-m", `--since=${from}`, "--format=%x00%cI", "--name-only", "HEAD"])
      .split("\0").filter(Boolean).map((block) => {
        const [at = "", ...files] = block.split("\n").filter(Boolean);
        return { at: new Date(at).toISOString(), files };
      }),
  };
}

async function main(argv: string[]): Promise<number> {
  const flag = (name: string): string | null => { const i = argv.indexOf(name); return i >= 0 ? (argv[i + 1] ?? null) : null; };
  const repo = flag("--repo");
  const out = flag("--out");
  const statePath = flag("--state");
  if (argv[0] !== "collect" || !repo || !out || !statePath) { console.error("ci-quarantine-queue: collect --repo owner/name --state q.json --out DIR [--hours 24]"); return 2; }
  const state = parseState(existsSync(statePath) ? readFileSync(statePath, "utf8") : null);
  const events = await collect(state, ghSource(repo, Number(flag("--hours") ?? 24)));
  if (events.length) {
    mkdirSync(resolve(out), { recursive: true });
    writeFileSync(join(out, "queue.json"), JSON.stringify(events));
  }
  console.log(`ci-quarantine-queue: ${events.length} events`);
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
