/**
 * A pull request gets a fast, scoped verdict; the merge queue still runs EVERYTHING.
 *
 * Each cut that takes work off a pull request in ci.yml (no e2e at all since 18/12/2026, macOS legs and tauri only
 * when their files change, one scoped quality job) is safe only because the merge group runs the whole suite before main
 * moves: an e2e broken by a PR that does not touch its files is caught by the queue.
 * These tests evaluate the real `if:` expressions of ci.yml for each event, and every
 * guard carries a mutation that must turn it red.
 *
 * @covers GATE-22, GATE-28, GATE-29, GATE-31, GATE-32, GATE-34, GATE-35, GATE-37
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { classify, judgeEvent } from "./ci-changes.ts";
import { declaredQueueChanges, queueBase, showAt, undeclaredDrift } from "./ci-queue-changes.ts";
import { gitEnv } from "../tests/setup/bun-test-preload";

type Step = { name?: string; id?: string; if?: string; run?: string; uses?: string; with?: Record<string, unknown> };
type Job = { if?: string; needs?: string | string[]; strategy?: { matrix?: Record<string, unknown> }; steps?: Step[] };
type Doc = { jobs: Record<string, Job> };

const TEXT = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
const parse = (t: string) => (Bun as unknown as { YAML: { parse(t: string): Doc } }).YAML.parse(t);

// ---- A small evaluator of GitHub Actions expressions (the subset ci.yml uses). ----
type Value = string | number | boolean | null | Record<string, unknown> | unknown[];
type Ctx = Record<string, unknown>;

function tokenize(src: string): string[] {
  const out: string[] = [];
  const re = /\s*(?:(\x27(?:[^\x27]|\x27\x27)*\x27)|(==|!=|&&|\|\||<=|>=|[!()<>,[\].])|(-?\d+(?:\.\d+)?)|([A-Za-z_][A-Za-z0-9_-]*))/y;
  let i = 0;
  while (i < src.length) {
    if (/^\s*$/.test(src.slice(i))) break;
    re.lastIndex = i;
    const m = re.exec(src);
    if (!m) throw new Error(`cannot tokenize at: ${src.slice(i)}`);
    out.push(m[0].trim());
    i = re.lastIndex;
  }
  return out;
}

const truthy = (v: Value) => !(v === false || v === null || v === 0 || v === "" || v === undefined);
const loose = (v: Value) => (typeof v === "string" ? v.toLowerCase() : v);

export function evaluate(expr: string, ctx: Ctx): Value {
  const src = expr.trim().replace(/^\$\{\{/, "").replace(/\}\}$/, "");
  const t = tokenize(src);
  let p = 0;
  const peek = () => t[p];
  const eat = (s?: string) => {
    const v = t[p++];
    if (s !== undefined && v !== s) throw new Error(`expected ${s}, got ${v} in ${src}`);
    return v!;
  };
  const functions: Record<string, (...a: Value[]) => Value> = {
    always: () => true,
    cancelled: () => Boolean(ctx.__cancelled),
    success: () => !ctx.__failed,
    failure: () => Boolean(ctx.__failed),
    contains: (a, b) => (Array.isArray(a) ? a.map((x) => loose(x as Value)).includes(loose(b)) : String(a ?? "").toLowerCase().includes(String(b).toLowerCase())),
    startsWith: (a, b) => String(a ?? "").toLowerCase().startsWith(String(b).toLowerCase()),
    fromJSON: (a) => JSON.parse(String(a)),
    toJSON: (a) => JSON.stringify(a),
    // No file exists in the evaluation: a baseline-missing condition is taken as true.
    hashFiles: () => "",
    format: (f, ...a) => String(f).replace(/\{(\d+)\}/g, (_, n) => String(a[Number(n)] ?? "")),
  };
  const primary = (): Value => {
    const token = eat();
    if (token === "(") {
      const v = or();
      eat(")");
      return post(v);
    }
    if (token === "!") return !truthy(primary());
    if (token.startsWith("'")) return post(token.slice(1, -1).replace(/''/g, "'"));
    if (/^-?\d/.test(token)) return Number(token);
    if (token === "true") return true;
    if (token === "false") return false;
    if (token === "null") return null;
    if (peek() === "(") {
      eat("(");
      const args: Value[] = [];
      while (peek() !== ")") {
        args.push(or());
        if (peek() === ",") eat(",");
      }
      eat(")");
      const fn = functions[token];
      if (!fn) throw new Error(`unknown function ${token}`);
      return post(fn(...args));
    }
    return post((ctx as Record<string, Value>)[token] ?? null);
  };
  const post = (v: Value): Value => {
    for (;;) {
      if (peek() === ".") {
        eat(".");
        const k = eat();
        v = k === "*" ? v : v && typeof v === "object" ? ((v as Record<string, Value>)[k] ?? null) : null;
      } else if (peek() === "[") {
        eat("[");
        const k = or();
        eat("]");
        v = v && typeof v === "object" ? ((v as Record<string, Value>)[String(k)] ?? null) : null;
      } else return v;
    }
  };
  const comparison = (): Value => {
    let l = primary();
    while (peek() === "==" || peek() === "!=") {
      const op = eat();
      const r = primary();
      // GitHub casts null and '' alike (both 0): the output of a step that never ran equals ''.
      const same = (l === null && r === "") || (l === "" && r === null) || loose(l) === loose(r);
      l = op === "==" ? same : !same;
    }
    return l;
  };
  const and = (): Value => {
    let l = comparison();
    while (peek() === "&&") {
      eat();
      const r = comparison();
      l = truthy(l) ? r : l;
    }
    return l;
  };
  const or = (): Value => {
    let l = and();
    while (peek() === "||") {
      eat();
      const r = and();
      l = truthy(l) ? l : r;
    }
    return l;
  };
  const v = or();
  if (p !== t.length) throw new Error(`trailing tokens in ${src}: ${t.slice(p).join(" ")}`);
  return v;
}

// ---- Scenarios. ----
type Event = "pull_request" | "merge_group" | "push";
const ok = { result: "success" };
const skipped = { result: "skipped" };

/** What every job of the run sees: `changes` answered like a small diff that touches neither e2e-critical nor tauri files. */
function ctx(event: Event, over: { e2e?: string; tauri?: string; tauriFiles?: boolean; wide?: string; screens?: string } = {}): Ctx {
  return {
    github: {
      event_name: event,
      ref: event === "push" ? "refs/heads/main" : event === "merge_group" ? "refs/heads/gh-readonly-queue/main/pr-1-x" : "refs/pull/1/merge",
      repository: "armonia/topics-app",
      run_attempt: 1,
      event: { pull_request: { head: { repo: { full_name: "armonia/topics-app" } }, labels: [] } },
    },
    vars: {},
    runner: { environment: "github-hosted" },
    matrix: { shard: 1 },
    needs: {
      "light-placement": { ...ok, outputs: { label: "" } },
      changes: {
        ...ok,
        outputs: {
          e2e: over.e2e ?? "true",
          tauri: over.tauri ?? (event === "pull_request" && !over.tauriFiles ? "false" : "true"),
          process_groups: "true",
          macos: event === "pull_request" ? "false" : "true",
          tauri_systems: event === "pull_request" ? '["ubuntu-latest"]' : '["macos-latest","windows-latest","ubuntu-latest"]',
          proven: "false",
          superseded: "",
          screens: over.screens ?? "false",
        },
      },
      hcloud: skipped,
      "unit-scope": event === "pull_request" ? { ...ok, outputs: { wide: over.wide ?? "false" } } : skipped,
      // On a pull request prepare-e2e and client-bundle are skipped: it runs no e2e.
      "prepare-e2e": event === "pull_request" ? skipped : { ...ok, outputs: { "plan-ok": "true", shards: "" } },
      "client-bundle": event === "pull_request" ? skipped : ok,
      "process-groups": ok,
      "unit-shard": ok,
      unit: ok,
      gates: ok,
      "pr-unit": event === "pull_request" ? ok : skipped,
      "gates-2": ok,
      growth: ok,
      check: ok,
    },
    steps: {},
  };
}

const runs = (doc: Doc, job: string, c: Ctx) => {
  const j = doc.jobs[job];
  if (!j) return false;
  return j.if === undefined ? true : truthy(evaluate(String(j.if), c));
};
const matrix = (doc: Doc, job: string, c: Ctx, key: string) => {
  const raw = doc.jobs[job]?.strategy?.matrix?.[key];
  return typeof raw === "string" ? evaluate(raw, c) : raw;
};
const step = (doc: Doc, job: string, name: string) => doc.jobs[job]?.steps?.find((s) => s.name === name || s.id === name);

const FULL_SHARDS = [1, 2, 3, 4, 5, 6, 7, 8];

/** The merge group's `e2e (0)`: the specs the group's diff touches, out of the PR tier too. */
export const TOUCHED_E2E_STEP = "E2E dei file toccati, anche fuori dal tier (merge group)";

/** Every job of the e2e tier: none of them runs on a pull request, all of them in the merge group. */
const E2E_TIER_JOBS = ["hcloud", "prepare-e2e", "e2e-lane", "client-bundle", "e2e", "living-doc"];

/** The gates steps a pull request leaves to the merge queue (they need a build or a browser). */
export const QUEUE_ONLY_GATES = [
  "Verify dev overlay stripped from the production bundle",
  "Bundle size budget",
  "Route latency budget",
  "Upload CI route-latency baseline",
  "Click-to-ink budget",
];

/** The steps of gates that run only on a pull request: their queue share is gates-2 and the unit shards. */
export const PR_ONLY_GATES = [
  "Install age (pull request unit)",
  "pr-unit",
  "CI script guards (pull request; gates-2 runs them on merge group and push)",
];

/**
 * Walks a job step by step the way the runner does: each `if:` (default `success()`) is
 * evaluated with the outcomes of the steps before it, so a setup step that is skipped
 * skips everything gated on it. Every step that runs is taken as green.
 */
export function walkSteps(doc: Doc, job: string, c: Ctx): Map<string, boolean> {
  const ran = new Map<string, boolean>();
  const steps: Record<string, { outcome: string; conclusion: string }> = {};
  for (const st of doc.jobs[job]?.steps ?? []) {
    const go = truthy(evaluate(String(st.if ?? "success()"), { ...c, steps }));
    const key = st.id ?? st.name ?? st.uses ?? "";
    ran.set(key, go);
    if (st.id) steps[st.id] = { outcome: go ? "success" : "skipped", conclusion: go ? "success" : "skipped" };
  }
  return ran;
}

/** Runs a `run:` script in bash -eo pipefail (as Actions does) with stubbed tools; returns stdout + exit code. */
export function runShell(script: string, c: Ctx, prelude: string): { out: string; code: number } {
  const g = c.github as Record<string, string>;
  const body = script.replace(/\$\{\{\s*github\.event_name\s*\}\}/g, g.event_name).replace(/\$\{\{\s*github\.base_ref\s*\}\}/g, "main");
  if (/\$\{\{/.test(body)) throw new Error(`unrendered expression in: ${body}`);
  const r = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", `${prelude}\n${body}`]);
  return { out: r.stdout.toString(), code: r.exitCode ?? -1 };
}

const LINT_STEP = "Lint client + relay worker + server (eslint)";
const STUB_BUN = 'bun() { echo "bun $*"; }';

/** The guard commands the PR step of gates runs after its diff check, one per line. */
export function ciScriptGuards(doc: Doc): string[] {
  const run = step(doc, "pr-unit", "CI script guards (pull request; gates-2 runs them on merge group and push)")?.run ?? "";
  const tail = run.slice(run.indexOf("\nfi\n") + 4);
  return tail.split("\n").map((l) => l.trim()).filter(Boolean);
}

/** Every job `job` waits for, directly or through another one. */
export function needsClosure(doc: Doc, job: string): Set<string> {
  const seen = new Set<string>();
  const walk = (j: string) => {
    const n = doc.jobs[j]?.needs;
    for (const d of Array.isArray(n) ? n : n ? [n] : []) if (!seen.has(d) && seen.add(d)) walk(d);
  };
  walk(job);
  return seen;
}

/** The jobs that really run the unit tests of the touched files on this event, steps that run counted. */
export function touchedRunners(doc: Doc, c: Ctx): string[] {
  const out: string[] = [];
  const wide = (c.needs as Record<string, { outputs?: { wide?: string } }>)["unit-scope"]?.outputs?.wide === "true";
  for (const job of Object.keys(doc.jobs)) {
    if (!runs(doc, job, c)) continue;
    const walked = walkSteps(doc, job, c);
    // A step with `--no-full` leaves a wide selection to the shards: it counts for narrow diffs only.
    const code = (st: Step) => (st.run ?? "").split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
    const hit = (doc.jobs[job]!.steps ?? []).some((st) => walked.get(st.id ?? st.name ?? st.uses ?? "") && /scripts\/test-touched\.ts/.test(code(st)) && !/--list/.test(code(st)) && !(wide && /--no-full/.test(code(st))));
    if (hit) out.push(job);
  }
  return out;
}

/**
 * Semantic comparison of the merge_group and push runs of `mineText` against `baseText`: every job
 * runs or not alike, waits for the same jobs (the PR-only jobs aside (the old plan job, pr-unit), always skipped there), the
 * steps that run are the same text, and the e2e matrix is the same. One line per difference.
 */
export function queueDrift(baseText: string, mineText: string): string[] {
  const base = parse(baseText);
  const mine = parse(mineText);
  const drift: string[] = [];
  const NEW_JOBS = new Set(["pr-e2e-plan", "pr-unit"]);
  const keyOf = (st: Step) => st.id ?? st.name ?? st.uses ?? "";
  for (const event of ["merge_group", "push"] as const) {
    const c = ctx(event);
    for (const job of new Set([...Object.keys(base.jobs), ...Object.keys(mine.jobs)])) {
      const b = base.jobs[job];
      const m = mine.jobs[job];
      if (!b || !m) {
        // A job that never runs on this event, added or removed, changes nothing the queue runs.
        if (b ? runs(base, job, c) : runs(mine, job, c)) drift.push(`${event}: job ${job} added or removed`);
        continue;
      }
      if (runs(base, job, c) !== runs(mine, job, c)) drift.push(`${event}: ${job} runs differently`);
      const needs = (d: Doc) => [...needsClosure(d, job)].filter((n) => !NEW_JOBS.has(n)).sort().join(",");
      if (needs(base) !== needs(mine)) drift.push(`${event}: ${job} waits for other jobs`);
      const keys = (j: Job) => Object.keys(j.strategy?.matrix ?? {});
      const evaluated = (d: Doc, j: Job) => JSON.stringify(keys(j).map((k) => matrix(d, job, c, k)));
      if (evaluated(base, b) !== evaluated(mine, m)) drift.push(`${event}: ${job} matrix differs`);
      const wb = walkSteps(base, job, c);
      const wm = walkSteps(mine, job, c);
      for (const key of new Set([...wb.keys(), ...wm.keys()])) {
        if ((wb.get(key) ?? false) !== (wm.get(key) ?? false)) {
          drift.push(`${event}: ${job} step ${key} runs differently`);
          continue;
        }
        if (!wb.get(key)) continue;
        const strip = (j: Job) => JSON.stringify({ ...(j.steps ?? []).find((st) => keyOf(st) === key), if: undefined });
        if (strip(b) !== strip(m)) drift.push(`${event}: ${job} step ${key} changed`);
      }
    }
  }
  return drift;
}

/** What the merge queue must run whatever the diff: every guard, one line per violation. */
export function mergeGroupGaps(text: string): string[] {
  const doc = parse(text);
  const gaps: string[] = [];
  for (const event of ["merge_group", "push"] as const) {
    const c = ctx(event, { e2e: "true" });
    // growth runs only on push, before and after this change.
    const jobs = ["changes", "prepare-e2e", "client-bundle", "e2e", "tauri", "unit-shard", "unit", "gates", "gates-2", "check", ...(event === "push" ? ["growth"] : [])];
    for (const job of jobs) {
      if (!runs(doc, job, c)) gaps.push(`${event}: ${job} does not run`);
    }
    if (JSON.stringify(matrix(doc, "process-groups", c, "os")) !== '["ubuntu-latest","macos-latest"]') gaps.push(`${event}: process-groups without macOS`);
    // Push runs the macOS leg whatever the answer; the merge group follows the files it adds (ci-changes.ts).
    const noMac = ctx(event);
    (noMac.needs as { changes: { outputs: Record<string, string> } }).changes.outputs.macos = "false";
    const noMacLegs = JSON.stringify(matrix(doc, "process-groups", noMac, "os"));
    if (event === "push" && noMacLegs !== '["ubuntu-latest","macos-latest"]') gaps.push(`${event}: process-groups macOS follows the diff`);
    if (event === "merge_group" && noMacLegs !== '["ubuntu-latest"]') gaps.push(`${event}: process-groups macOS runs on a group with no macOS file`);
    const shards = matrix(doc, "e2e", c, "shard");
    // The merge group adds `e2e (0)`, the specs its diff touches (out of the tier too): a pull
    // request ran them until 18/12/2026, and runs no e2e any more. A push to main needs none.
    const wantShards = event === "merge_group" ? [0, ...FULL_SHARDS] : FULL_SHARDS;
    if (JSON.stringify(shards) !== JSON.stringify(wantShards)) gaps.push(`${event}: e2e shards ${JSON.stringify(shards)}`);
    const touchedAt = (shard: number) => walkSteps(doc, "e2e", { ...c, matrix: { shard } }).get(TOUCHED_E2E_STEP) ?? false;
    if (event === "merge_group" && !touchedAt(0)) gaps.push(`${event}: e2e (0) does not run the touched specs`);
    if (FULL_SHARDS.some(touchedAt)) gaps.push(`${event}: a tier shard runs the touched specs`);
    if (event === "merge_group") {
      const touched = step(doc, "e2e", TOUCHED_E2E_STEP) as (Step & { env?: Record<string, string> }) | undefined;
      const diffsTheGroup = touched?.env?.GROUP_BASE === "${{ github.event.merge_group.base_sha }}" && /bun run check:e2e-touched --base="\$GROUP_BASE"/.test(touched?.run ?? "");
      if (!diffsTheGroup) gaps.push(`${event}: the touched specs are not those of the group's diff`);
      if ((touched as Record<string, unknown> | undefined)?.["continue-on-error"] !== undefined) gaps.push(`${event}: the touched specs cannot turn the group red`);
    }
    // The whole tier: the plan of prepare-e2e reduces only on a pull request.
    const plan = step(doc, "prepare-e2e", "plan")?.run ?? "";
    // The shards read the plan of prepare-e2e, and the bundle of client-bundle.
    const download = step(doc, "e2e", "Scarica il piano di sharding");
    const planFrom = (prepOk: string) => {
      const x = structuredClone(c) as { needs: Record<string, { outputs?: Record<string, string> }> };
      x.needs["prepare-e2e"]!.outputs = { "plan-ok": prepOk };
      return truthy(evaluate(String(download?.if ?? "false"), x as Ctx));
    };
    if (!planFrom("true") || planFrom("false")) gaps.push(`${event}: e2e plan not from prepare-e2e`);
    if (!/if \[ "\$\{\{ github\.event_name \}\}" = "pull_request" \]; then[\s\S]*--only only\.json[\s\S]*?\n\s*fi/.test(plan)) gaps.push(`${event}: prepare-e2e plan may be reduced`);
    // gates and gates-2 walked step by step: every step runs here (setup included), except the PR share of gates,
    // D24 on push (no unit of work) and retry steps (if: steps.X.outcome == 'failure'), skipped on a green walk by design.
    for (const job of ["gates", "gates-2"]) {
      const retries = new Set((doc.jobs[job]?.steps ?? []).filter((st: Step) => /^\$\{\{\s*steps\.[\w-]+\.outcome == 'failure'\s*\}\}$/.test(String(st.if ?? ""))).map((st: Step) => st.id ?? st.name ?? ""));
      for (const [name, go] of walkSteps(doc, job, c)) {
        if (job === "gates" && (PR_ONLY_GATES.includes(name) || (event === "push" && name.includes("(spec-flow D24)")))) continue;
        if (!go && !retries.has(name)) gaps.push(`${event}: ${job} skips ${name}`);
      }
    }
    for (const name of [...QUEUE_ONLY_GATES, "browsers", "setup", LINT_STEP]) if (!step(doc, "gates", name)) gaps.push(`${event}: gates has no step ${name}`);
    // The lint script itself, run with bun stubbed: the queue must lint the whole tree, nothing else.
    const lint = runShell(step(doc, "gates", LINT_STEP)?.run ?? "", c, STUB_BUN);
    if (lint.code !== 0 || lint.out.trim() !== "bun run lint") gaps.push(`${event}: gates does not lint the whole tree (${JSON.stringify(lint.out.trim())})`);
    // The landing demo and the graphify guards stay in gates-2, never gated to pull requests.
    for (const name of ["Landing demo boots clean", "Guardie del rebuild del grafo (graphify-regen)"]) {
      const st = step(doc, "gates-2", name);
      if (!st || !truthy(evaluate(String(st.if ?? "true"), { ...c, steps: { setup: { outcome: "success" } } }))) gaps.push(`${event}: gates-2 skips ${name}`);
    }
    // The CI script guards a PR runs only when its diff touches scripts/, deploy/ or .github/:
    // the queue is their only net, so each command must run in gates-2, whole and unneutralized.
    for (const cmd of ciScriptGuards(doc)) {
      const st = doc.jobs["gates-2"]?.steps?.find((s) => (s.run ?? "").split("\n").some((l) => l.trim() === cmd));
      if (!st) {
        gaps.push(`${event}: gates-2 does not run ${cmd}`);
        continue;
      }
      if (!truthy(evaluate(String(st.if ?? "true"), { ...c, steps: { setup: { outcome: "success" } } }))) gaps.push(`${event}: gates-2 skips ${cmd}`);
      if ((st as Record<string, unknown>)["continue-on-error"] !== undefined) gaps.push(`${event}: gates-2 lets ${cmd} fail (continue-on-error)`);
      if (/\|\|\s*true|;\s*true\b|\bexit 0\b|\|\|\s*:/.test(st.run ?? "")) gaps.push(`${event}: gates-2 neutralizes ${cmd}`);
    }
  }
  return gaps;
}

/** What a pull request must NOT do any more (the cuts), plus what it still must do. */
export function pullRequestGaps(text: string): string[] {
  const doc = parse(text);
  const c = ctx("pull_request");
  const gaps: string[] = [];
  // NO E2E ON A PULL REQUEST (18/12/2026): nothing of the e2e tier starts, whatever the
  // diff and whatever capacity is online; the merge group runs every shard. A job that
  // would run is a slot of the organisation's 20 taken for nothing the PR verdict needs.
  const pcOn = { ...c, vars: { PC_CI: "1", PERMANENT_NODE_CI: "1" } };
  for (const job of E2E_TIER_JOBS) {
    if (runs(doc, job, c) || runs(doc, job, pcOn)) gaps.push(`${job} runs on a PR`);
  }
  // A pull request run must never mark its tree as judged: it ran less than main runs.
  for (const st of doc.jobs.changes?.steps ?? []) {
    if (/tree-verdict --mark/.test(st.run ?? "") && truthy(evaluate(String(st.if ?? "true"), { ...c, steps: { impact: { outputs: { reduced: "false" } } } }))) gaps.push("changes marks the tree of a PR run as judged");
  }
  // The touched tests run once: narrow diff = pr-unit alone, wide diff = the shards alone (gates leaves it with --no-full).
  const narrowRunners = JSON.stringify(touchedRunners(doc, c));
  const wideRunners = JSON.stringify(touchedRunners(doc, ctx("pull_request", { wide: "true" })));
  if (narrowRunners !== '["pr-unit"]') gaps.push(`touched tests on a narrow PR run in ${narrowRunners}`);
  if (wideRunners !== '["unit-shard"]') gaps.push(`touched tests on a wide PR run in ${wideRunners}`);
  if (JSON.stringify(matrix(doc, "process-groups", c, "os")) !== '["ubuntu-latest"]') gaps.push("process-groups macOS on a PR that touches no macOS file");
  if (runs(doc, "tauri", c)) gaps.push("tauri runs on a PR that touches none of its files");
  // verdict needs tauri, so on a PR tauri must not run at all, even on its own files: the merge queue judges it.
  if (runs(doc, "tauri", ctx("pull_request", { tauriFiles: true }))) gaps.push("tauri holds the PR verdict");
  if (!(doc.jobs.verdict?.needs ?? []).includes("tauri")) gaps.push("verdict does not wait for tauri (merge group)");
  for (const job of ["e2e", "unit-shard"]) {
    const cache = doc.jobs[job]?.steps?.find((s) => s.name === "Restore node_modules");
    if (!cache?.uses?.startsWith("actions/cache") || !JSON.stringify(cache).includes("hashFiles('bun.lock', 'client/bun.lock'")) gaps.push(`${job}: no node_modules cache`);
  }
  if (!doc.jobs.e2e?.steps?.some((s) => s.name === "Restore the Playwright browsers")) gaps.push("e2e: no browser cache");
  if (!doc.jobs.tauri?.steps?.some((s) => s.uses?.startsWith("Swatinem/rust-cache"))) gaps.push("tauri: no Rust build cache");
  for (const job of ["unit-shard", "unit", "gates-2"]) if (runs(doc, job, c)) gaps.push(`${job} runs on a PR`);
  // A diff too wide for one job (whole suite, >40 files) gets the four unit shards back.
  const wide = ctx("pull_request", { wide: "true" });
  for (const job of ["unit-shard", "unit"]) if (!runs(doc, job, wide)) gaps.push(`${job} skipped on a wide PR`);
  if (!runs(doc, "unit-scope", c)) gaps.push("unit-scope does not run on a PR");
  if (needsClosure(doc, "unit-scope").has("changes")) gaps.push("unit-scope waits for changes");
  if (!step(doc, "pr-unit", "pr-unit")?.run?.includes("--budget=600 --no-full")) gaps.push("gates: runs a wide selection in one job");
  if (!runs(doc, "gates", c)) gaps.push("gates does not run on a PR");
  // The verdict path is the longer of gates and pr-unit, not their sum: neither waits for the other, `check` waits for both.
  if (!runs(doc, "pr-unit", c)) gaps.push("pr-unit does not run on a PR");
  if (needsClosure(doc, "pr-unit").has("gates") || needsClosure(doc, "gates").has("pr-unit")) gaps.push("gates and pr-unit run in series");
  if (!(doc.jobs.check?.needs as string[] | undefined)?.includes("pr-unit")) gaps.push("check does not wait for pr-unit");
  if (!step(doc, "pr-unit", "pr-unit")?.run?.includes("scripts/test-touched.ts")) gaps.push("gates: no unit tests of the touched files");
  // The fast gates: the queue-only steps and the browser install do not run on a PR.
  const prepared = { ...c, steps: { setup: { outcome: "success" } } };
  for (const name of QUEUE_ONLY_GATES) {
    const st = step(doc, "gates", name);
    if (st && truthy(evaluate(String(st.if ?? "true"), prepared))) gaps.push(`gates runs ${name} on a PR`);
  }
  const browsers = step(doc, "gates", "browsers");
  if (browsers && truthy(evaluate(String(browsers.if ?? "true"), c))) gaps.push("gates installs the browsers on a PR");
  if (!step(doc, "gates", "Lint client + relay worker + server (eslint)")?.run?.includes("scripts/lint.ts touched")) gaps.push("gates lints the whole tree on a PR");
  if (!step(doc, "pr-unit", "CI script guards (pull request; gates-2 runs them on merge group and push)")?.run?.includes("grep -qE '^(scripts|deploy|\\.github)/'")) gaps.push("gates runs the CI script guards on every PR");
  // The guard step run with git diff failing: every guard must run, never an early exit 0.
  const guardStep = step(doc, "pr-unit", "CI script guards (pull request; gates-2 runs them on merge group and push)")?.run ?? "";
  const stubs = 'git() { return 128; }\nbash() { echo "ran $*"; }\nsh() { echo "ran $*"; }\npython3() { echo "ran $*"; }\nbun() { echo "ran $*"; }';
  const failed = runShell(guardStep, c, stubs);
  if (failed.code !== 0 || failed.out.split("\n").filter((l) => l.startsWith("ran ")).length !== ciScriptGuards(doc).length) gaps.push("gates skips the CI script guards when git diff fails");
  const quiet = runShell(guardStep, c, stubs.replace("return 128;", "echo client/app.tsx;"));
  if (quiet.out.includes("ran ")) gaps.push("gates runs the CI script guards on a diff outside scripts/, deploy/, .github/");
  const touched = runShell(guardStep, c, stubs.replace("return 128;", "echo scripts/x.sh;"));
  if (touched.out.split("\n").filter((l) => l.startsWith("ran ")).length !== ciScriptGuards(doc).length) gaps.push("gates skips the CI script guards on a diff that touches scripts/");
  return gaps;
}

/** The light job of a UI pull request: the touched specs and their shots, before the approval. */
export const PR_SCREENS_JOB = "pr-screens";

/**
 * The screens of a pull request, from its changed files to the job: `classify` answers
 * `screens`, `changes` hands it on, and `pr-screens` runs on a pull request that touches
 * client/src or tests/e2e and on no other run. One line per violation.
 */
export function prScreensGaps(text: string): string[] {
  const doc = parse(text);
  const gaps: string[] = [];
  const job = doc.jobs[PR_SCREENS_JOB] as (Job & { name?: string; "continue-on-error"?: unknown; steps?: (Step & { with?: Record<string, unknown> })[] }) | undefined;
  if (!job) return [`no ${PR_SCREENS_JOB} job`];
  // The answer of `changes` as ci.yml computes it from the scope step, then the job's own `if:`.
  const handedOn = (files: string[]) => {
    const scope = String(classify(files).screens);
    const out = (doc.jobs.changes as Job & { outputs?: Record<string, string> }).outputs?.screens;
    return out ? String(evaluate(out, { steps: { scope: { outputs: { screens: scope } }, queue: { outputs: {} }, proof: { outputs: {} }, supersede: { outputs: {} } } }) ?? "") : "";
  };
  const runsFor = (event: Event, files: string[]) => runs(doc, PR_SCREENS_JOB, ctx(event, { screens: handedOn(files) }));
  const ui = { "client/src": ["client/src/components/Sidebar/TopicItem.tsx"], "tests/e2e": ["tests/e2e/add-menu.spec.ts"] };
  for (const [what, files] of Object.entries(ui)) {
    if (!runsFor("pull_request", files)) gaps.push(`no screens on a PR that touches ${what}`);
    for (const event of ["merge_group", "push"] as const) if (runsFor(event, files)) gaps.push(`${PR_SCREENS_JOB} runs on ${event}`);
  }
  if (runsFor("pull_request", ["server/routes/tasks.ts", "shared/board.ts"])) gaps.push("screens on a server-only PR");
  if (runsFor("pull_request", ["docs/board-protocol.md"])) gaps.push("screens on a documents-only PR");
  // Light and non-blocking: one job, no shard, never the verdict, never read as the board's e2e row.
  if (job.strategy?.matrix) gaps.push(`${PR_SCREENS_JOB} is a matrix`);
  if (job["continue-on-error"] !== true) gaps.push(`${PR_SCREENS_JOB} blocks the verdict`);
  if (/^e2e( \(\d+\))?$/.test(job.name ?? PR_SCREENS_JOB)) gaps.push(`${PR_SCREENS_JOB} reads as the board's e2e row`);
  const steps = job.steps ?? [];
  const touched = steps.find((st) => /bun run check:e2e-touched --base="origin\/\$\{\{ github\.base_ref \}\}"/.test(st.run ?? ""));
  if (!touched) gaps.push(`${PR_SCREENS_JOB} does not run the specs the PR touches`);
  if (steps.some((st) => /npx playwright test/.test(st.run ?? ""))) gaps.push(`${PR_SCREENS_JOB} runs more than the touched specs`);
  const upload = steps.find((st) => st.uses?.startsWith("actions/upload-artifact") && st.with?.name === "e2e-screens");
  if (!upload || !String(upload.with?.path ?? "").includes("test-results/**/*.png")) gaps.push(`${PR_SCREENS_JOB} does not upload e2e-screens`);
  // The shots of a red spec are the ones the review needs most.
  if (upload && !String(upload.if ?? "").includes("always()")) gaps.push(`${PR_SCREENS_JOB} uploads nothing when a spec is red`);
  return gaps;
}

describe("the screens of a UI pull request, before the approval", () => {
  it("a PR that touches client/src or tests/e2e runs the light screens job, a server-only PR does not", () => {
    expect(prScreensGaps(TEXT)).toEqual([]);
  });

  it("mutation: the screens job removed, red", () => {
    const i = TEXT.indexOf("\n  pr-screens:\n");
    const m = TEXT.slice(0, i) + TEXT.slice(i).replace("\n  pr-screens:\n", "\n  pr-screens-gone:\n");
    expect(prScreensGaps(m)).toEqual(["no pr-screens job"]);
  });

  it("mutation: the screens job on every PR that the e2e reads (server-only too), red", () => {
    const m = TEXT.replace("&& needs.changes.outputs.screens == 'true' }}", "&& needs.changes.outputs.e2e != 'false' }}");
    expect(m).not.toBe(TEXT);
    expect(prScreensGaps(m)).toContain("screens on a server-only PR");
  });

  it("mutation: `changes` stops handing on the answer, red", () => {
    const m = TEXT.replace("|| steps.scope.outputs.screens }}", "|| 'false' }}");
    expect(m).not.toBe(TEXT);
    expect(prScreensGaps(m)).toContain("no screens on a PR that touches client/src");
  });

  it("mutation: the screens job blocks the verdict, red", () => {
    const i = TEXT.indexOf("\n  pr-screens:\n");
    const m = TEXT.slice(0, i) + TEXT.slice(i).replace("    continue-on-error: true\n", "");
    expect(prScreensGaps(m)).toContain("pr-screens blocks the verdict");
  });

  it("mutation: the shots not uploaded, red", () => {
    const i = TEXT.indexOf("\n  pr-screens:\n");
    const m = TEXT.slice(0, i) + TEXT.slice(i).replace("          name: e2e-screens\n", "          name: e2e-shots\n");
    expect(prScreensGaps(m)).toContain("pr-screens does not upload e2e-screens");
  });

  it("mutation: the screens job also on the merge group, red", () => {
    const m = TEXT.replace("if: ${{ !cancelled() && github.event_name == 'pull_request' && needs.changes.result == 'success' && needs.changes.outputs.screens == 'true' }}", "if: ${{ !cancelled() && needs.changes.result == 'success' && needs.changes.outputs.screens == 'true' }}");
    expect(m).not.toBe(TEXT);
    expect(prScreensGaps(m)).toContain("pr-screens runs on merge_group");
  });
});

describe("the merge queue runs the whole suite whatever the diff", () => {
  it("ci-changes answers 'everything' for a merge group, even with no file listed", async () => {
    const v = await judgeEvent({ event: "merge_group", payload: {}, repo: "armonia/topics-app", token: "" }, async () => {
      throw new Error("no network in a merge group judgment");
    });
    expect(Object.values(v).filter((x) => typeof x === "boolean").every(Boolean)).toBe(true);
  });

  it("on merge_group and on push every heavy job runs with the full e2e matrix and the unreduced plan", () => {
    expect(mergeGroupGaps(TEXT)).toEqual([]);
  });


  it("mutation: prepare-e2e skipped on merge_group, red", () => {
    const m = TEXT.replace("needs.changes.result == 'success' && github.event_name != 'pull_request' }}", "needs.changes.result == 'success' && github.event_name == 'push' }}");
    expect(m).not.toBe(TEXT);
    expect(mergeGroupGaps(m)).toContain("merge_group: prepare-e2e does not run");
  });

  it("mutation: the e2e job taken off merge_group with the PR, red", () => {
    const m = TEXT.replace("if: ${{ !cancelled() && github.event_name != 'pull_request' && needs.prepare-e2e.result == 'success' }}", "if: ${{ !cancelled() && github.event_name == 'push' && needs.prepare-e2e.result == 'success' }}");
    expect(m).not.toBe(TEXT);
    expect(mergeGroupGaps(m)).toContain("merge_group: e2e does not run");
  });

  it("mutation: the shards ignore the plan of prepare-e2e on merge_group, red", () => {
    const m = TEXT.replace("if: ${{ matrix.shard != 0 && needs.prepare-e2e.outputs.plan-ok == 'true' }}", "if: ${{ matrix.shard != 0 }}");
    expect(m).not.toBe(TEXT);
    expect(mergeGroupGaps(m)).toContain("merge_group: e2e plan not from prepare-e2e");
  });

  it("mutation: the full e2e matrix cut on merge_group, red", () => {
    const m = TEXT.replace("&& '[0, 1, 2, 3, 4, 5, 6, 7, 8]' ||", "&& '[0, 1, 2]' ||");
    expect(m).not.toBe(TEXT);
    expect(mergeGroupGaps(m)).toContain("merge_group: e2e shards [0,1,2]");
  });

  it("mutation: the full e2e matrix cut on push, red", () => {
    const m = TEXT.replace("|| '[1, 2, 3, 4, 5, 6, 7, 8]')) }}", "|| '[1, 2]')) }}");
    expect(m).not.toBe(TEXT);
    expect(mergeGroupGaps(m)).toContain("push: e2e shards [1,2]");
  });

  it("the merge group runs the specs its diff touches, in e2e (0) beside the shards", () => {
    expect(mergeGroupGaps(TEXT).filter((g) => /touched|e2e \(0\)|e2e shards/.test(g))).toEqual([]);
  });

  it("mutation: no e2e (0) in the merge group (the touched specs left to the nightly), red", () => {
    const m = TEXT.replace("&& '[0, 1, 2, 3, 4, 5, 6, 7, 8]' ||", "&& '[1, 2, 3, 4, 5, 6, 7, 8]' ||");
    expect(m).not.toBe(TEXT);
    expect(mergeGroupGaps(m)).toContain("merge_group: e2e shards [1,2,3,4,5,6,7,8]");
  });

  it("mutation: the touched-specs step gone from the merge group, red", () => {
    const m = TEXT.replace("matrix.shard == 0 && github.event_name == 'merge_group' }}", "matrix.shard == 0 && github.event_name == 'pull_request' }}");
    expect(m).not.toBe(TEXT);
    expect(mergeGroupGaps(m)).toContain("merge_group: e2e (0) does not run the touched specs");
  });

  it("mutation: the touched specs run on every shard, red", () => {
    const m = TEXT.replace("matrix.shard == 0 && github.event_name == 'merge_group' }}", "github.event_name == 'merge_group' }}");
    expect(m).not.toBe(TEXT);
    expect(mergeGroupGaps(m)).toContain("merge_group: a tier shard runs the touched specs");
  });

  it("mutation: the touched specs diffed against main instead of the group's base, red", () => {
    const m = TEXT.replace('bun run check:e2e-touched --base="$GROUP_BASE"', "bun run check:e2e-touched --base=origin/main");
    expect(m).not.toBe(TEXT);
    expect(mergeGroupGaps(m)).toContain("merge_group: the touched specs are not those of the group's diff");
  });


});

describe("a pull request takes the fast path", () => {
  it("only the fast checks: no job of the e2e tier, gates and the touched unit tests", () => {
    expect(pullRequestGaps(TEXT)).toEqual([]);
  });

  // The fix itself: put back the e2e of a pull request and this goes red.
  it("mutation: the e2e shards back on the PR, red", () => {
    const m = TEXT.replace("if: ${{ !cancelled() && github.event_name != 'pull_request' && needs.prepare-e2e.result == 'success' }}", "if: ${{ !cancelled() && (needs.prepare-e2e.result == 'success' || (github.event_name == 'pull_request' && needs.changes.result == 'success' && needs.prepare-e2e.result == 'skipped')) }}");
    expect(m).not.toBe(TEXT);
    expect(pullRequestGaps(m)).toContain("e2e runs on a PR");
  });

  it("mutation: the PR books the PC for e2e shards again, red", () => {
    const m = TEXT.replace("if: ${{ needs.changes.outputs.e2e != 'false' && (github.event_name == 'push' || github.event_name == 'merge_group') && ((vars.PERMANENT_NODE_CI || '1') != '0' || vars.PC_CI == '1') }}", "if: ${{ needs.changes.outputs.e2e != 'false' && (((github.event_name == 'push' || github.event_name == 'merge_group') && ((vars.PERMANENT_NODE_CI || '1') != '0' || vars.PC_CI == '1')) || (github.event_name == 'pull_request' && vars.PC_CI == '1')) }}");
    expect(m).not.toBe(TEXT);
    expect(pullRequestGaps(m)).toContain("hcloud runs on a PR");
  });

  it("mutation: a PR run marks its tree as judged again, red", () => {
    const m = TEXT.replace("      - name: Was this commit already judged by the merge queue?\n", "      - name: Mark the tree this pull request run tests\n        if: ${{ github.event_name == 'pull_request' && steps.impact.outputs.reduced == 'false' }}\n        run: npx spec-flow tree-verdict --mark\n\n      - name: Was this commit already judged by the merge queue?\n");
    expect(m).not.toBe(TEXT);
    expect(pullRequestGaps(m)).toContain("changes marks the tree of a PR run as judged");
  });

  for (const [needs, what] of [["changes", "changes"]]) it(`mutation: unit-scope waits for ${what} again, red`, () => {
    const m = TEXT.replace("  unit-scope:\n    timeout-minutes: 5\n", `  unit-scope:\n    timeout-minutes: 5\n    needs: [${needs}]\n`);
    expect(pullRequestGaps(m)).toContain(`unit-scope waits for ${what}`);
  });

  it("mutation: pr-unit waits for gates again, red", () => {
    const m = TEXT.replace("  pr-unit:\n    timeout-minutes: 15\n    needs: [changes, light-placement]", "  pr-unit:\n    timeout-minutes: 15\n    needs: [changes, light-placement, gates]");
    expect(m).not.toBe(TEXT);
    expect(pullRequestGaps(m)).toContain("gates and pr-unit run in series");
  });

  it("mutation: gates runs the wide selection too (no --no-full), the touched tests run twice, red", () => {
    const m = TEXT.replace("--budget=600 --no-full", "--budget=600");
    expect(pullRequestGaps(m).some((g) => g.startsWith("touched tests on a wide PR run in"))).toBe(true);
  });

  it("mutation: the shards also run on a narrow PR, the touched tests run twice, red", () => {
    const m = TEXT.replace("(github.event_name != 'pull_request' || needs.unit-scope.outputs.wide == 'true') }}", "true }}");
    expect(pullRequestGaps(m).some((g) => g.startsWith("touched tests on a narrow PR run in"))).toBe(true);
  });


  it("mutation: prepare-e2e back on the PR, red", () => {
    const m = TEXT.replace("needs.changes.result == 'success' && github.event_name != 'pull_request' }}", "needs.changes.result == 'success' }}");
    expect(pullRequestGaps(m)).toContain("prepare-e2e runs on a PR");
  });

});

describe("tauri and the setup caches", () => {
  it("mutation: tauri forced on every PR, red", () => {
    const m = TEXT.replace("&& github.event_name != 'pull_request' && needs.changes.outputs.tauri != 'false' }}", "}}");
    expect(pullRequestGaps(m)).toContain("tauri runs on a PR that touches none of its files");
  });

  it("mutation: tauri back on a PR that touches its files, red", () => {
    const m = TEXT.replace("&& github.event_name != 'pull_request' && needs.changes.outputs.tauri != 'false' }}", "&& needs.changes.outputs.tauri != 'false' }}");
    expect(pullRequestGaps(m)).toContain("tauri holds the PR verdict");
  });

  it("mutation: verdict no longer waits for tauri, red", () => {
    const m = TEXT.replace(/(\n  verdict:\n(?:.*\n)*?    needs: \[[^\]]*), tauri\]/, "$1]");
    expect(pullRequestGaps(m)).toContain("verdict does not wait for tauri (merge group)");
  });

  it("mutation: tauri skipped on merge_group, red", () => {
    const m = TEXT.replace("&& needs.changes.outputs.tauri != 'false' }}", "&& needs.changes.outputs.tauri != 'false' && github.event_name == 'pull_request' }}");
    expect(mergeGroupGaps(m)).toContain("merge_group: tauri does not run");
  });

  it("mutation: the node_modules cache of the shards removed, red", () => {
    const m = TEXT.replace(/      - name: Restore node_modules\n        continue-on-error: true\n        if: \$\{\{ needs\.changes\.outputs\.e2e != 'false' \}\}/, "      - name: Gone\n        continue-on-error: true\n        if: ${{ needs.changes.outputs.e2e != 'false' }}");
    expect(pullRequestGaps(m)).toContain("e2e: no node_modules cache");
  });
});

describe("one quality job on a pull request", () => {
  it("mutation: unit-shard skipped on merge_group too, red", () => {
    const i = TEXT.indexOf("\n  unit-shard:\n");
    const m = TEXT.slice(0, i) + TEXT.slice(i).replace("(github.event_name != 'pull_request' || needs.unit-scope.outputs.wide == 'true') }}", "github.event_name == 'push' }}");
    expect(m).not.toBe(TEXT);
    expect(mergeGroupGaps(m)).toContain("merge_group: unit-shard does not run");
  });

  it("the CI script guards list is read from gates, not empty", () => {
    expect(ciScriptGuards(parse(TEXT)).length).toBe(16);
  });

  it("mutation: a CI script guard step removed from gates-2, red", () => {
    const m = TEXT.replace(/      - name: Governatore dei runner permanenti \(ci-governor\)\n        if: [^\n]*\n        run: [^\n]*\n/, "");
    expect(m).not.toBe(TEXT);
    expect(mergeGroupGaps(m)).toContain("merge_group: gates-2 does not run python3 deploy/permanent-node/ci-governor.py --selftest");
    expect(mergeGroupGaps(m)).toContain("push: gates-2 does not run python3 deploy/permanent-node/ci-governor.py --selftest");
  });

  it("mutation: a CI script guard neutralized with || true in gates-2, red", () => {
    const m = TEXT.replace("        run: bash scripts/light-placement.test.sh\n", "        run: bash scripts/light-placement.test.sh || true\n");
    expect(m).not.toBe(TEXT);
    expect(mergeGroupGaps(m).some((g) => g.startsWith("merge_group: gates-2") && g.includes("light-placement"))).toBe(true);
  });

  it("mutation: a CI script guard in gates-2 gated to pull requests, red", () => {
    const m = TEXT.replace("      - name: Posto degli shard e2e (e2e-placement)\n        if: ${{ !cancelled() && steps.setup.outcome == 'success' }}", "      - name: Posto degli shard e2e (e2e-placement)\n        if: ${{ !cancelled() && steps.setup.outcome == 'success' && github.event_name == 'pull_request' }}");
    expect(m).not.toBe(TEXT);
    expect(mergeGroupGaps(m)).toContain("merge_group: gates-2 skips bash scripts/e2e-placement.test.sh");
    expect(mergeGroupGaps(m)).toContain("push: gates-2 skips bash scripts/e2e-placement.test.sh");
  });

  it("mutation: a CI script guard in gates-2 with continue-on-error, red", () => {
    const m = TEXT.replace("        run: bash scripts/ci-rerun-starved.test.sh\n", "        continue-on-error: true\n        run: bash scripts/ci-rerun-starved.test.sh\n");
    expect(m).not.toBe(TEXT);
    expect(mergeGroupGaps(m)).toContain("merge_group: gates-2 lets bash scripts/ci-rerun-starved.test.sh fail (continue-on-error)");
  });

  it("mutation: the landing demo gated to pull requests only, red", () => {
    const m = TEXT.replace("      - name: Landing demo boots clean\n        if: ${{ !cancelled() && steps.setup.outcome == 'success' }}", "      - name: Landing demo boots clean\n        if: ${{ !cancelled() && steps.setup.outcome == 'success' && github.event_name == 'pull_request' }}");
    expect(m).not.toBe(TEXT);
    expect(mergeGroupGaps(m)).toContain("merge_group: gates-2 skips Landing demo boots clean");
  });

  it("mutation: the unit tests of the touched files gone from gates, red", () => {
    const m = TEXT.replace("        id: pr-unit\n", "        id: pr-unit-gone\n");
    expect(pullRequestGaps(m)).toContain("gates: no unit tests of the touched files");
  });

  it("mutation: unit-shard left skipped on a wide PR, red", () => {
    const i = TEXT.indexOf("\n  unit-shard:\n");
    const m = TEXT.slice(0, i) + TEXT.slice(i).replace(" || needs.unit-scope.outputs.wide == 'true')", ")");
    expect(pullRequestGaps(m)).toContain("unit-shard skipped on a wide PR");
  });

  it("mutation: gates runs a wide selection itself, red", () => {
    const m = TEXT.replace("--budget=600 --no-full", "--budget=600");
    expect(pullRequestGaps(m)).toContain("gates: runs a wide selection in one job");
  });

  it("mutation: gates-2 back on the PR, red", () => {
    const i = TEXT.indexOf("\n  gates-2:\n");
    const m = TEXT.slice(0, i) + TEXT.slice(i).replace("&& github.event_name != 'pull_request' }}", "}}");
    expect(pullRequestGaps(m)).toContain("gates-2 runs on a PR");
  });
});

describe("fast gates on a pull request, everything in the queue", () => {
  const ifOf = (name: string) => `      - name: ${name}\n        if: \${{ !cancelled() && steps.setup.outcome == 'success' && github.event_name != 'pull_request' }}\n`;
  for (const name of QUEUE_ONLY_GATES) {
    it(`mutation: ${name} taken off merge_group, red`, () => {
      const m = TEXT.replace(ifOf(name), ifOf(name).replace("!= 'pull_request'", "== 'pull_request'"));
      expect(m).not.toBe(TEXT);
      expect(mergeGroupGaps(m)).toContain(`merge_group: gates skips ${name}`);
    });
    it(`mutation: ${name} back on the PR, red`, () => {
      const m = TEXT.replace(ifOf(name), ifOf(name).replace(" && github.event_name != 'pull_request'", ""));
      expect(m).not.toBe(TEXT);
      expect(pullRequestGaps(m)).toContain(`gates runs ${name} on a PR`);
    });
  }

  it("mutation: the browser install skipped on merge_group, red", () => {
    const m = TEXT.replace("        id: browsers\n        if: ${{ github.event_name != 'pull_request' }}", "        id: browsers\n        if: ${{ github.event_name == 'pull_request' }}");
    expect(m).not.toBe(TEXT);
    expect(mergeGroupGaps(m)).toContain("merge_group: gates skips browsers");
  });

  it("mutation: the touched-files lint used on merge_group too, red", () => {
    const m = TEXT.replace(/          else\n            bun run lint\n/, "          else\n            bun run scripts/lint.ts touched origin/main\n");
    expect(m).not.toBe(TEXT);
    expect(mergeGroupGaps(m).some((g) => g.startsWith("merge_group: gates does not lint the whole tree"))).toBe(true);
  });

  it("mutation: the CI script guards on every PR whatever the diff, red", () => {
    const m = TEXT.replace(`grep -qE '^(scripts|deploy|\\.github)/'`, "false");
    expect(pullRequestGaps(m)).toContain("gates runs the CI script guards on every PR");
  });

  it("mutation: the whole lint back on the PR, red", () => {
    const m = TEXT.replace('bun run scripts/lint.ts touched "origin/${{ github.base_ref }}"', "bun run lint");
    expect(pullRequestGaps(m)).toContain("gates lints the whole tree on a PR");
  });
});

describe("the queue holes the evergreen verifier found (M1, M3, M4, failed diff)", () => {
  it("M1 mutation: Preparation done gated to pull requests, red on every measure", () => {
    const m = TEXT.replace("        id: setup\n        run:", "        id: setup\n        if: ${{ github.event_name == 'pull_request' }}\n        run:");
    expect(m).not.toBe(TEXT);
    const g = mergeGroupGaps(m);
    for (const e of ["merge_group", "push"]) {
      expect(g).toContain(`${e}: gates skips setup`);
      expect(g).toContain(`${e}: gates skips ${LINT_STEP}`);
      expect(g).toContain(`${e}: gates skips Bundle size budget`);
    }
  });

  it("mutation: a dependency install gated to pull requests, red", () => {
    const i = TEXT.indexOf("\n  gates:\n");
    const m = TEXT.slice(0, i) + TEXT.slice(i).replace("      - name: Install client deps\n", "      - name: Install client deps\n        if: ${{ github.event_name == 'pull_request' }}\n");
    expect(m).not.toBe(TEXT);
    expect(mergeGroupGaps(m)).toContain("merge_group: gates skips Install client deps");
  });

  it("M3 mutation: the lint shortcut on every event but push, red on merge_group", () => {
    const m = TEXT.replace('if [ "${{ github.event_name }}" = "pull_request" ]; then\n            bun run scripts/lint.ts', 'if [ "${{ github.event_name }}" != "push" ]; then\n            bun run scripts/lint.ts');
    expect(m).not.toBe(TEXT);
    const g = mergeGroupGaps(m);
    expect(g.some((x) => x.startsWith("merge_group: gates does not lint the whole tree"))).toBe(true);
    expect(g.filter((x) => x.startsWith("push:"))).toEqual([]);
  });

  it("M4 mutation: the lint step gated to pull requests, red", () => {
    const m = TEXT.replace(`      - name: ${LINT_STEP}\n        if: \${{ !cancelled() && steps.setup.outcome == 'success' }}`, `      - name: ${LINT_STEP}\n        if: \${{ !cancelled() && steps.setup.outcome == 'success' && github.event_name == 'pull_request' }}`);
    expect(m).not.toBe(TEXT);
    expect(mergeGroupGaps(m)).toContain(`merge_group: gates skips ${LINT_STEP}`);
    expect(mergeGroupGaps(m)).toContain(`push: gates skips ${LINT_STEP}`);
  });

  it("mutation: a failed git diff skips the PR guards (fail-open), red", () => {
    const m = TEXT.replace("          else\n            echo \"git diff failed: running every CI script guard\"\n", "          else\n            exit 0\n");
    expect(pullRequestGaps(m)).toContain("gates skips the CI script guards when git diff fails");
  });
});

describe("macOS legs (5 slots in all)", () => {
  it("mutation: the macOS leg cut on push too, red", () => {
    const m = TEXT.replace("github.event_name != 'push' && needs.changes.outputs.macos == 'false'", "needs.changes.outputs.macos == 'false'");
    expect(m).not.toBe(TEXT);
    expect(mergeGroupGaps(m)).toContain("push: process-groups macOS follows the diff");
  });

  it("mutation: the macOS leg back on every PR, red", () => {
    const m = TEXT.replace(`'["ubuntu-latest"]' || '["ubuntu-latest", "macos-latest"]'`, `'["ubuntu-latest", "macos-latest"]' || '["ubuntu-latest", "macos-latest"]'`);
    expect(pullRequestGaps(m)).toContain("process-groups macOS on a PR that touches no macOS file");
  });
});

describe("the evaluator reads expressions like GitHub", () => {
  it("&& and || return operands, == ignores case, functions work", () => {
    expect(evaluate("${{ 'a' == 'A' }}", {})).toBe(true);
    expect(evaluate("${{ false && 'x' || 'y' }}", {})).toBe("y");
    expect(evaluate("${{ fromJSON('[1, 2]') }}", {})).toEqual([1, 2]);
    expect(evaluate("${{ !cancelled() && needs.a.result == 'success' }}", { needs: { a: ok } })).toBe(true);
  });
});

describe("merge_group and push are the same as on main", () => {
  // Against the merge base, not the tip: a branch cut before main changed the queue did not change it (ci-queue-changes.ts).
  const base = queueBase();
  const baseText = showAt(base, ".github/workflows/ci.yml") ?? TEXT;

  it("every job and step that runs on the queue and on push is what its merge base with origin/main runs, or is declared", () => {
    expect(undeclaredDrift(queueDrift(baseText, TEXT), declaredQueueChanges(undefined, base))).toEqual([]);
  });

  it("mutation: a step of unit-shard left off the queue, red", () => {
    const m = TEXT.replace("      - name: Install age\n        if: ${{ runner.environment == 'github-hosted' }}", "      - name: Install age\n        if: ${{ github.event_name == 'pull_request' && runner.environment == 'github-hosted' }}");
    expect(m).not.toBe(TEXT);
    expect(queueDrift(TEXT, m).length).toBeGreaterThan(0);
  });

  it("mutation: the e2e matrix cut on the queue, red", () => {
    const m = TEXT.replace("&& '[0, 1, 2, 3, 4, 5, 6, 7, 8]' ||", "&& '[0, 1, 2, 3]' ||");
    expect(m).not.toBe(TEXT);
    expect(queueDrift(TEXT, m)).toContain("merge_group: e2e matrix differs");
  });

  it("mutation: the queue e2e waits for one more job, red", () => {
    const m = TEXT.replace("    needs: [changes, prepare-e2e, hcloud, e2e-lane]\n", "    needs: [changes, prepare-e2e, hcloud, e2e-lane, gates]\n");
    expect(m).not.toBe(TEXT);
    expect(queueDrift(TEXT, m)).toContain("push: e2e waits for other jobs");
  });
});
