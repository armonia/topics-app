#!/usr/bin/env bun
/**
 * How many GitHub machines one event can hold AT THE SAME TIME, read from the workflow files.
 *
 * The organisation is on GitHub Free: 20 hosted jobs at once, 5 of them on macOS. Counted by hand
 * the number drifts with every new job, so it is computed: for each scenario, the jobs whose `if:`
 * says they run, and the largest set of them in which none waits for another (matrix legs counted,
 * capped by `max-parallel`). Workflows do not wait for each other, so their peaks add up.
 *
 * It is the worst case of the graph, not a forecast: a job that ends in seconds counts like one that
 * runs for an hour. The repository variables are the ones in force: no permanent node, no PC.
 *
 *   bun run scripts/ci-job-peak.ts                      # the table of this checkout
 *   bun run scripts/ci-job-peak.ts <workflows dir>      # of another one (a before/after)
 *
 * @covers GATE-49
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { classify } from "./ci-changes.ts";
import { evaluate, truthy, type Ctx, type Value } from "./workflow-expression.ts";

type Job = {
  needs?: string | string[];
  if?: string | boolean;
  uses?: string;
  strategy?: { matrix?: Record<string, unknown>; "max-parallel"?: number | string };
};
type Trigger = { paths?: string[]; types?: string[]; branches?: string[]; tags?: string[] } | null;
type Workflow = { on?: string | string[] | Record<string, Trigger>; jobs: Record<string, Job> };

export type Scenario = {
  id: string;
  event: "pull_request" | "merge_group" | "push" | "schedule";
  files: string[];
  /** A push whose tree the merge queue already judged. */
  proven?: boolean;
  /** `schedule`: only this workflow is the one whose cron fired. */
  only?: string;
};

const WIDE = [
  ".github/workflows/ci.yml", "client/src/App.tsx", "tests/e2e/add-menu.spec.ts", "server-rs/src/main.rs",
  "native/turn-host/src/main.rs", "runtime/db/schema.sql", "shared/board.ts", "scripts/ci-changes.ts",
];

export const SCENARIOS: Scenario[] = [
  { id: "PR normal", event: "pull_request", files: ["cli/topics.ts"] },
  { id: "PR UI", event: "pull_request", files: ["client/src/App.tsx"] },
  { id: "PR wide", event: "pull_request", files: WIDE },
  { id: "merge_group", event: "merge_group", files: WIDE },
  { id: "push main (judged by the queue)", event: "push", files: WIDE, proven: true },
  { id: "push main (not judged)", event: "push", files: WIDE },
  { id: "nightly e2e", event: "schedule", files: [], only: "e2e-nightly.yml" },
];

const list = (v: string | string[] | undefined): string[] => (v === undefined ? [] : [v].flat());

/** The trigger of `wf` for this scenario, or undefined when the event does not start it. */
function trigger(file: string, wf: Workflow, s: Scenario): Trigger | undefined {
  const on = typeof wf.on === "string" ? { [wf.on]: null } : Array.isArray(wf.on) ? Object.fromEntries(wf.on.map((e) => [e, null])) : (wf.on ?? {});
  if (s.only && file !== s.only) return undefined;
  if (!(s.event in on)) return undefined;
  const t = (on as Record<string, Trigger>)[s.event] ?? null;
  const types = t?.types;
  // A push here is a push to main: a trigger on tags alone, or on other branches, does not fire.
  if (s.event === "push" && ((t?.tags && !t.branches) || (t?.branches && !t.branches.includes("main")))) return undefined;
  if (s.event === "pull_request" && types && !types.includes("synchronize")) return undefined;
  if (t?.paths && !s.files.some((f) => t.paths!.some((p) => new Bun.Glob(p).match(f)))) return undefined;
  return t;
}

/** What the jobs that hand an answer on would answer for this scenario. */
function outputs(s: Scenario): Record<string, Record<string, string>> {
  // A queue run answers "everything" (ci-changes.ts, no file listed); every other event its own diff.
  const v = classify(s.event === "merge_group" ? [] : s.files);
  const judged = s.proven === true;
  // The names `changes` writes to GITHUB_OUTPUT; a tree already judged reaches no heavy job.
  const answer = (b: boolean) => String(!judged && b);
  const changes: Record<string, string> = {
    e2e: answer(v.run.e2e),
    tauri: answer(v.run.tauri),
    process_groups: answer(v.run.processGroups),
    screens: answer(v.screens),
    e2e_full: answer(v.e2eFull),
    macos: String(v.macos),
    tauri_systems: JSON.stringify(v.tauriSystems),
  };
  changes.proven = String(judged);
  changes.superseded = "false";
  const wide = s.files.includes(".github/workflows/ci.yml");
  return {
    changes,
    "unit-scope": { wide: String(wide) },
    scope: { contract: String(s.files.some((f) => /^(runtime|shared)\//.test(f))) },
    pending: { work: "true" },
    screens: { changed: "true" },
  };
}

function context(s: Scenario, needs: Record<string, unknown>): Ctx {
  return {
    github: {
      event_name: s.event,
      ref: s.event === "pull_request" ? "refs/pull/1/merge" : "refs/heads/main",
      repository: "o/r",
      event: { action: "synchronize", label: { name: "" }, pull_request: { head: { repo: { full_name: "o/r" } }, labels: [] } },
    },
    vars: { PERMANENT_NODE_CI: "0", PC_CI: "0" },
    inputs: {},
    needs,
  } as unknown as Ctx;
}

const expression = (text: unknown, ctx: Ctx): Value => {
  const t = String(text);
  return evaluate(t.includes("${{") ? t : `\${{ ${t} }}`, ctx);
};

/** Matrix legs that can be up together: the product of the dimensions, minus excludes, under max-parallel. */
export function width(job: Job, ctx: Ctx): number {
  const matrix = job.strategy?.matrix;
  let legs = 1;
  if (matrix) {
    const value = (v: unknown) => (typeof v === "string" && v.includes("${{") ? expression(v, ctx) : v);
    let combinations: Record<string, unknown>[] = [{}];
    for (const [key, spec] of Object.entries(matrix)) {
      if (key === "include" || key === "exclude") continue;
      const values = value(spec) as unknown[];
      combinations = combinations.flatMap((c) => values.map((v) => ({ ...c, [key]: v })));
    }
    const excluded = (value(matrix.exclude ?? []) ?? []) as Record<string, unknown>[];
    combinations = combinations.filter((c) => !excluded.some((e) => Object.entries(e).every(([k, v]) => c[k] === v)));
    const include = (value(matrix.include ?? []) ?? []) as unknown[];
    legs = (Object.keys(matrix).some((k) => k !== "include" && k !== "exclude") ? combinations.length : 0) + include.length;
  }
  const cap = job.strategy?.["max-parallel"];
  const max = typeof cap === "string" ? Number(expression(cap, ctx)) : cap;
  return max ? Math.min(legs, max) : legs;
}

const STATUS_FUNCTION = /\b(always|cancelled|failure|success)\(\)/;

/** The jobs of one workflow that run in this scenario, with their width and everything they wait for. */
export function running(wf: Workflow, s: Scenario): Map<string, { width: number; after: Set<string> }> {
  const answers = outputs(s);
  const ran = new Map<string, boolean>();
  const after = new Map<string, Set<string>>();
  const widths = new Map<string, number>();
  const visit = (name: string): void => {
    if (ran.has(name)) return;
    const job = wf.jobs[name]!;
    const needs = list(job.needs);
    needs.forEach(visit);
    after.set(name, new Set(needs.flatMap((n) => [n, ...after.get(n)!])));
    const ctx = context(s, Object.fromEntries(needs.map((n) => [n, { result: ran.get(n) ? "success" : "skipped", outputs: ran.get(n) ? (answers[n] ?? {}) : {} }])));
    const text = job.if === undefined ? "" : String(job.if);
    const own = text === "" || truthy(expression(text, ctx));
    // Without a status function GitHub adds `success()`: a skipped need skips the job.
    const runs = own && (STATUS_FUNCTION.test(text) || needs.every((n) => ran.get(n)));
    ran.set(name, runs);
    if (runs) widths.set(name, job.uses ? 1 : width(job, ctx));
  };
  Object.keys(wf.jobs).forEach(visit);
  return new Map([...widths].map(([name, w]) => [name, { width: w, after: after.get(name)! }]));
}

/** The heaviest set of jobs in which none waits for another. */
export function peak(jobs: Map<string, { width: number; after: Set<string> }>): { total: number; names: string[] } {
  const names = [...jobs.keys()];
  const free = (a: string, b: string) => !jobs.get(a)!.after.has(b) && !jobs.get(b)!.after.has(a);
  const left = names.map((_, i) => names.slice(i).reduce((sum, n) => sum + jobs.get(n)!.width, 0));
  let best = { total: 0, names: [] as string[] };
  const grow = (from: number, chosen: string[], total: number) => {
    if (total > best.total) best = { total, names: [...chosen] };
    for (let i = from; i < names.length && total + left[i]! > best.total; i++) {
      const n = names[i]!;
      if (chosen.every((c) => free(c, n))) grow(i + 1, [...chosen, n], total + jobs.get(n)!.width);
    }
  };
  grow(0, [], 0);
  return best;
}

export type Row = { scenario: string; peak: number; total: number; workflows: Record<string, { peak: number; names: string[] }> };

export function measure(dir: string, scenarios: Scenario[] = SCENARIOS): Row[] {
  const files = readdirSync(dir).filter((f) => f.endsWith(".yml")).sort();
  const parsed = files.map((f) => [f, (Bun as unknown as { YAML: { parse(t: string): Workflow } }).YAML.parse(readFileSync(join(dir, f), "utf8"))] as const);
  return scenarios.map((s) => {
    const row: Row = { scenario: s.id, peak: 0, total: 0, workflows: {} };
    for (const [file, wf] of parsed) {
      if (trigger(file, wf, s) === undefined) continue;
      const jobs = running(wf, s);
      if (!jobs.size) continue;
      const top = peak(jobs);
      row.peak += top.total;
      // All the legs of the event, for the total: `max-parallel` delays them, it does not remove them.
      row.total += [...jobs.keys()].reduce((sum, n) => {
        const job = wf.jobs[n]!;
        const uncapped: Job = { ...job, strategy: job.strategy ? { matrix: job.strategy.matrix } : undefined };
        return sum + (job.uses ? 1 : width(uncapped, context(s, Object.fromEntries(list(job.needs).map((d) => [d, { result: "success", outputs: outputs(s)[d] ?? {} }])))));
      }, 0);
      row.workflows[file.replace(/\.yml$/, "")] = { peak: top.total, names: top.names };
    }
    return row;
  });
}

if (import.meta.main) {
  const dir = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? join(import.meta.dir, "..", ".github", "workflows");
  console.log("scenario | peak at once | jobs in all | peak per workflow");
  console.log("---|---|---|---");
  const rows = measure(dir);
  for (const row of rows) {
    const per = Object.entries(row.workflows).map(([w, v]) => `${w} ${v.peak}`).join(", ");
    console.log(`${row.scenario} | ${row.peak} | ${row.total} | ${per}`);
  }
  if (process.argv.includes("--jobs")) for (const row of rows) console.log(row.scenario, JSON.stringify(row.workflows));
}
