/**
 * A pull request gets a fast, scoped verdict; the merge queue still runs EVERYTHING.
 *
 * Each cut that takes work off a pull request in ci.yml (macOS legs and tauri only
 * when their files change, one scoped quality job) is safe only because the merge group runs the whole suite before main
 * moves: an e2e broken by a PR that does not touch its files is caught by the queue.
 * These tests evaluate the real `if:` expressions of ci.yml for each event, and every
 * guard carries a mutation that must turn it red.
 *
 * @covers GATE-22, GATE-28, GATE-29, GATE-31, GATE-32, GATE-34, GATE-35, GATE-37
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { judgeEvent } from "./ci-changes.ts";
import { gitEnv } from "../tests/setup/bun-test-preload";

type Step = { name?: string; id?: string; if?: string; run?: string; uses?: string };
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
      l = op === "==" ? loose(l) === loose(r) : loose(l) !== loose(r);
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
function ctx(event: Event, over: { e2e?: string; tauri?: string; tauriFiles?: boolean; wide?: string } = {}): Ctx {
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
          reduced: event === "pull_request" ? "true" : "",
        },
      },
      // The PR e2e plan: its own job, skipped on merge_group and push.
      "pr-e2e-plan": event === "pull_request" ? { ...ok, outputs: { ok: "true", shards: "[0, 1, 2]" } } : skipped,
      hcloud: skipped,
      "unit-scope": event === "pull_request" ? { ...ok, outputs: { wide: over.wide ?? "false" } } : skipped,
      // On a pull request prepare-e2e and client-bundle are skipped: `changes` plans, the cache builds.
      "prepare-e2e": event === "pull_request" ? skipped : { ...ok, outputs: { "plan-ok": "true", shards: "" } },
      "client-bundle": event === "pull_request" ? skipped : ok,
      "process-groups": ok,
      "unit-shard": ok,
      unit: ok,
      gates: ok,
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

/** Every file `bun run build:client` reads (vite.config.ts, scripts/build-client*.ts and their imports). */
const BUNDLE_INPUTS = ["client/**", "shared/**", "scripts/build-client.ts", "scripts/build-client-publish.ts", "server/lib/client-bundle.ts", "server/lib/path-containment.ts", "server/lib/real-path.ts", "package.json", "bun.lock", ".bun-version"];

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
  const run = step(doc, "gates", "CI script guards (pull request; gates-2 runs them on merge group and push)")?.run ?? "";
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
 * runs or not alike, waits for the same jobs (the PR plan job aside, always skipped there), the
 * steps that run are the same text, and the e2e matrix is the same. One line per difference.
 */
export function queueDrift(baseText: string, mineText: string): string[] {
  const base = parse(baseText);
  const mine = parse(mineText);
  const drift: string[] = [];
  const NEW_JOBS = new Set(["pr-e2e-plan"]);
  const keyOf = (st: Step) => st.id ?? st.name ?? st.uses ?? "";
  for (const event of ["merge_group", "push"] as const) {
    const c = ctx(event);
    for (const job of new Set([...Object.keys(base.jobs), ...Object.keys(mine.jobs)])) {
      const b = base.jobs[job];
      const m = mine.jobs[job];
      if (!b || !m) {
        if (!NEW_JOBS.has(job) || (m && runs(mine, job, c))) drift.push(`${event}: job ${job} added or removed`);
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

/**
 * A change to what the queue or push runs is allowed only when the pull request declares it, line by line, in
 * QUEUE_CHANGES_FILE: the declaration sits in the diff, so the review sees that the gate changes on purpose. Without
 * it, a PR that only meant to speed up pull requests could quietly weaken the queue (GATE-37). Only the lines the
 * change adds against origin/main count (declaredByThisChange): a line left by an older PR declares nothing.
 */
export const QUEUE_CHANGES_FILE = ".github/ci-queue-changes.txt";
/** Only the lines this change adds count: a line already on main covers a whole step, not the next edit to it. */
export function declaredByThisChange(mineText: string, mainText: string): string {
  const onMain = new Set(mainText.split("\n").map((l) => l.trim()));
  return mineText.split("\n").filter((l) => !onMain.has(l.trim())).join("\n");
}
export function undeclaredDrift(drift: string[], declaredText: string): string[] {
  const declared = new Set(declaredText.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")));
  return drift.filter((d) => !declared.has(d));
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
    // Even with an answer that says "no macOS file", the queue runs the macOS leg.
    const noMac = ctx(event);
    (noMac.needs as { changes: { outputs: Record<string, string> } }).changes.outputs.macos = "false";
    if (JSON.stringify(matrix(doc, "process-groups", noMac, "os")) !== '["ubuntu-latest","macos-latest"]') gaps.push(`${event}: process-groups macOS follows the diff`);
    const shards = matrix(doc, "e2e", c, "shard");
    if (JSON.stringify(shards) !== JSON.stringify(FULL_SHARDS)) gaps.push(`${event}: e2e shards ${JSON.stringify(shards)}`);
    // The whole tier: the plan of prepare-e2e reduces only on a pull request.
    const plan = step(doc, "prepare-e2e", "plan")?.run ?? "";
    // The PR plan job and the bundle cache never reach the queue: the shards read
    // the plan and the bundle of prepare-e2e and client-bundle, as before.
    if (runs(doc, "pr-e2e-plan", c)) gaps.push(`${event}: pr-e2e-plan runs`);
    const key = step(doc, "e2e", "bundle-key");
    if (!key || truthy(evaluate(String(key.if ?? "true"), c))) gaps.push(`${event}: e2e takes the bundle from the PR cache`);
    const download = step(doc, "e2e", "Scarica il piano di sharding");
    const planFrom = (prepOk: string, changesOk: string) => {
      const x = structuredClone(c) as { needs: Record<string, { outputs?: Record<string, string> }> };
      x.needs["prepare-e2e"]!.outputs = { "plan-ok": prepOk };
      x.needs["pr-e2e-plan"]!.outputs = { ok: changesOk };
      return truthy(evaluate(String(download?.if ?? "false"), x as Ctx));
    };
    if (!planFrom("true", "") || planFrom("false", "true")) gaps.push(`${event}: e2e plan not from prepare-e2e`);
    if (!/if \[ "\$\{\{ github\.event_name \}\}" = "pull_request" \]; then[\s\S]*--only only\.json[\s\S]*?\n\s*fi/.test(plan)) gaps.push(`${event}: prepare-e2e plan may be reduced`);
    // gates and gates-2 walked step by step: every step runs here (setup included, so no
    // measure is skipped behind it), except the PR share of gates that the queue runs elsewhere.
    for (const job of ["gates", "gates-2"]) {
      for (const [name, go] of walkSteps(doc, job, c)) {
        if (job === "gates" && PR_ONLY_GATES.includes(name)) continue;
        if (!go) gaps.push(`${event}: ${job} skips ${name}`);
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
  // The e2e of a PR: `pr-e2e-plan` plans them from the diff, off the critical path of
  // gates and unit, and they start in one wave, with no prepare-e2e or client-bundle in front.
  for (const job of ["prepare-e2e", "client-bundle"]) if (runs(doc, job, c)) gaps.push(`${job} runs on a PR`);
  if (!runs(doc, "e2e", c)) gaps.push("e2e does not run on a PR");
  if (JSON.stringify(matrix(doc, "e2e", c, "shard")) !== "[0,1,2]") gaps.push("e2e shards are not the plan of pr-e2e-plan");
  const plan = step(doc, "pr-e2e-plan", "pr-plan");
  if (!runs(doc, "pr-e2e-plan", c) || !plan || !plan.run?.includes("e2e-plan-shards.ts")) gaps.push("pr-e2e-plan does not plan the e2e of a PR");
  if (step(doc, "changes", "pr-plan")) gaps.push("changes still plans the e2e of a PR");
  if (!needsClosure(doc, "e2e").has("pr-e2e-plan")) gaps.push("e2e does not wait for pr-e2e-plan");
  for (const job of ["gates", "gates-2", "unit-scope", "unit-shard", "unit", "check"]) {
    if (needsClosure(doc, job).has("pr-e2e-plan")) gaps.push(`${job} waits for the e2e plan`);
  }
  // The touched tests run once: narrow diff = gates alone, wide diff = the shards alone (gates leaves it with --no-full).
  const narrowRunners = JSON.stringify(touchedRunners(doc, c));
  const wideRunners = JSON.stringify(touchedRunners(doc, ctx("pull_request", { wide: "true" })));
  if (narrowRunners !== '["gates"]') gaps.push(`touched tests on a narrow PR run in ${narrowRunners}`);
  if (wideRunners !== '["unit-shard"]') gaps.push(`touched tests on a wide PR run in ${wideRunners}`);
  const download = step(doc, "e2e", "Scarica il piano di sharding");
  if (!truthy(evaluate(String(download?.if ?? "false"), c))) gaps.push("e2e does not download the plan of pr-e2e-plan");
  // The bundle key is the hash of every input of the build, and the bundle is named by it.
  const key = step(doc, "e2e", "bundle-key");
  if (!key || !truthy(evaluate(String(key.if), c))) gaps.push("e2e: no bundle cache on a PR");
  const run = key?.run ?? "";
  const hashArgs = run.slice(run.indexOf("hashFiles("), run.indexOf(") }}"));
  for (const input of BUNDLE_INPUTS) if (!hashArgs.includes(`'${input}'`)) gaps.push(`bundle key ignores ${input}`);
  for (const name of ["bundle-cache", "Save the client bundle by input hash (pull request)"]) {
    if (!JSON.stringify(step(doc, "e2e", name) ?? {}).includes("${{ steps.bundle-key.outputs.key }}")) gaps.push(`e2e: ${name} not keyed by the inputs`);
  }
  const buildEnv = (step(doc, "e2e", "Build client, and install Playwright browsers (Chromium + WebKit) meanwhile") as { env?: Record<string, string> } | undefined)?.env ?? {};
  if (!String(buildEnv.TOPICS_BUILD_SHA ?? "").includes("steps.bundle-key.outputs.key")) gaps.push("a cached bundle carries the sha of the commit that built it");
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
  if (!step(doc, "gates", "pr-unit")?.run?.includes("--budget=600 --no-full")) gaps.push("gates: runs a wide selection in one job");
  if (!runs(doc, "gates", c)) gaps.push("gates does not run on a PR");
  const prUnit = step(doc, "gates", "pr-unit");
  if (!prUnit?.run?.includes("scripts/test-touched.ts")) gaps.push("gates: no unit tests of the touched files");
  // The fast gates: the queue-only steps and the browser install do not run on a PR.
  const prepared = { ...c, steps: { setup: { outcome: "success" } } };
  for (const name of QUEUE_ONLY_GATES) {
    const st = step(doc, "gates", name);
    if (st && truthy(evaluate(String(st.if ?? "true"), prepared))) gaps.push(`gates runs ${name} on a PR`);
  }
  const browsers = step(doc, "gates", "browsers");
  if (browsers && truthy(evaluate(String(browsers.if ?? "true"), c))) gaps.push("gates installs the browsers on a PR");
  if (!step(doc, "gates", "Lint client + relay worker + server (eslint)")?.run?.includes("scripts/lint.ts touched")) gaps.push("gates lints the whole tree on a PR");
  if (!step(doc, "gates", "CI script guards (pull request; gates-2 runs them on merge group and push)")?.run?.includes("grep -qE '^(scripts|deploy|\\.github)/'")) gaps.push("gates runs the CI script guards on every PR");
  // The guard step run with git diff failing: every guard must run, never an early exit 0.
  const guardStep = step(doc, "gates", "CI script guards (pull request; gates-2 runs them on merge group and push)")?.run ?? "";
  const stubs = 'git() { return 128; }\nbash() { echo "ran $*"; }\nsh() { echo "ran $*"; }\npython3() { echo "ran $*"; }\nbun() { echo "ran $*"; }';
  const failed = runShell(guardStep, c, stubs);
  if (failed.code !== 0 || failed.out.split("\n").filter((l) => l.startsWith("ran ")).length !== ciScriptGuards(doc).length) gaps.push("gates skips the CI script guards when git diff fails");
  const quiet = runShell(guardStep, c, stubs.replace("return 128;", "echo client/app.tsx;"));
  if (quiet.out.includes("ran ")) gaps.push("gates runs the CI script guards on a diff outside scripts/, deploy/, .github/");
  const touched = runShell(guardStep, c, stubs.replace("return 128;", "echo scripts/x.sh;"));
  if (touched.out.split("\n").filter((l) => l.startsWith("ran ")).length !== ciScriptGuards(doc).length) gaps.push("gates skips the CI script guards on a diff that touches scripts/");
  return gaps;
}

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

  it("mutation: the PR plan job run on merge_group too, red", () => {
    const m = TEXT.replace("if: ${{ !cancelled() && github.event_name == 'pull_request' && needs.changes.result == 'success' && needs.changes.outputs.e2e == 'true' }}", "if: ${{ !cancelled() && github.event_name != 'push' && needs.changes.result == 'success' && needs.changes.outputs.e2e == 'true' }}");
    expect(m).not.toBe(TEXT);
    expect(mergeGroupGaps(m)).toContain("merge_group: pr-e2e-plan runs");
  });

  it("mutation: the shards read the plan of changes on merge_group, red", () => {
    const m = TEXT.replace("(github.event_name == 'pull_request' && needs.pr-e2e-plan.outputs.ok || needs.prepare-e2e.outputs.plan-ok)", "(needs.pr-e2e-plan.outputs.ok || needs.prepare-e2e.outputs.plan-ok)");
    expect(m).not.toBe(TEXT);
    expect(mergeGroupGaps(m)).toContain("merge_group: e2e plan not from prepare-e2e");
  });

  it("mutation: the full e2e matrix cut on merge_group, red", () => {
    const m = TEXT.replace("|| '[1, 2, 3, 4, 5, 6, 7, 8]')) }}", "|| '[1, 2]')) }}");
    expect(m).not.toBe(TEXT);
    expect(mergeGroupGaps(m)).toContain("merge_group: e2e shards [1,2]");
  });


});

describe("a pull request takes the fast path", () => {
  it("only the jobs its diff needs; the e2e shards are the plan of pr-e2e-plan, in one wave", () => {
    expect(pullRequestGaps(TEXT)).toEqual([]);
  });

  it("mutation: the PR shards back on the plan of prepare-e2e, red", () => {
    const m = TEXT.replace("(needs.pr-e2e-plan.outputs.shards || '[0, 1, 2, 3, 4, 5, 6, 7, 8]')", "(needs.prepare-e2e.outputs.shards || '[0, 1, 2, 3, 4, 5, 6, 7, 8]')");
    expect(pullRequestGaps(m)).toContain("e2e shards are not the plan of pr-e2e-plan");
  });

  it("mutation: gates waits for the e2e plan again, red", () => {
    const m = TEXT.replace(/(\n  gates:\n(?:.*\n)*?    needs: \[changes, light-placement)\]/, "$1, pr-e2e-plan]");
    expect(pullRequestGaps(m)).toContain("gates waits for the e2e plan");
  });

  it("mutation: unit-scope waits for the e2e plan again, red", () => {
    const m = TEXT.replace("  unit-scope:\n    timeout-minutes: 5\n    needs: [changes]", "  unit-scope:\n    timeout-minutes: 5\n    needs: [changes, pr-e2e-plan]");
    expect(pullRequestGaps(m)).toContain("unit-scope waits for the e2e plan");
  });

  it("mutation: the plan back as a step of changes, red", () => {
    const m = TEXT.replace("      - name: Mark the tree this pull request run tests\n", "      - name: Plan the e2e shards of this pull request\n        id: pr-plan\n        run: bun run scripts/e2e-plan-shards.ts 16\n\n      - name: Mark the tree this pull request run tests\n");
    expect(pullRequestGaps(m)).toContain("changes still plans the e2e of a PR");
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

  it("mutation: the bundle key forgets an input (shared/), red", () => {
    const m = TEXT.replace("'!client/node_modules/**', 'shared/**', ", "'!client/node_modules/**', ");
    expect(pullRequestGaps(m)).toContain("bundle key ignores shared/**");
  });

  it("mutation: the bundle restored by a fixed key, red", () => {
    const m = TEXT.replace("          path: public/\n          key: ${{ steps.bundle-key.outputs.key }}\n", "          path: public/\n          key: client-bundle\n");
    expect(pullRequestGaps(m)).toContain("e2e: bundle-cache not keyed by the inputs");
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
    expect(ciScriptGuards(parse(TEXT)).length).toBe(10);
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
  it("mutation: the macOS leg cut on merge_group too, red", () => {
    const m = TEXT.replace("github.event_name == 'pull_request' && needs.changes.outputs.macos == 'false'", "needs.changes.outputs.macos == 'false'");
    expect(m).not.toBe(TEXT);
    expect(mergeGroupGaps(m)).toContain("merge_group: process-groups macOS follows the diff");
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
  const DECLARED = (() => {
    let mine = "";
    try {
      mine = readFileSync(new URL(`../${QUEUE_CHANGES_FILE}`, import.meta.url), "utf8");
    } catch {
      return "";
    }
    const r = Bun.spawnSync(["git", "show", `origin/main:${QUEUE_CHANGES_FILE}`], { cwd: new URL("..", import.meta.url).pathname, env: gitEnv() });
    return declaredByThisChange(mine, r.exitCode === 0 ? r.stdout.toString() : "");
  })();
  const baseText = (() => {
    const r = Bun.spawnSync(["git", "show", "origin/main:.github/workflows/ci.yml"], { cwd: new URL("..", import.meta.url).pathname, env: gitEnv() });
    return r.exitCode === 0 ? r.stdout.toString() : TEXT;
  })();

  it("every job and step that runs on the queue and on push is what origin/main runs, or is declared", () => {
    expect(undeclaredDrift(queueDrift(baseText, TEXT), DECLARED)).toEqual([]);
  });

  it("a declared queue change passes, an undeclared one stays red", () => {
    const m = TEXT.replace("|| '[1, 2, 3, 4, 5, 6, 7, 8]')) }}", "|| '[1, 2, 3]')) }}");
    const drift = queueDrift(TEXT, m);
    expect(undeclaredDrift(drift, "")).toContain("merge_group: e2e matrix differs");
    expect(undeclaredDrift(drift, "# comment\nmerge_group: e2e matrix differs\npush: e2e matrix differs\n")).toEqual([]);
  });

  it("a line already on main declares nothing for the next change to the same step", () => {
    const line = "merge_group: e2e matrix differs\npush: e2e matrix differs\n";
    const m = TEXT.replace("|| '[1, 2, 3, 4, 5, 6, 7, 8]')) }}", "|| '[1, 2, 3]')) }}");
    expect(undeclaredDrift(queueDrift(TEXT, m), declaredByThisChange(line, line))).toContain("merge_group: e2e matrix differs");
    expect(undeclaredDrift(queueDrift(TEXT, m), declaredByThisChange(line, ""))).toEqual([]);
  });

  it("mutation: a step of unit-shard left off the queue, red", () => {
    const m = TEXT.replace("      - name: Install age\n        if: ${{ runner.environment == 'github-hosted' }}", "      - name: Install age\n        if: ${{ github.event_name == 'pull_request' && runner.environment == 'github-hosted' }}");
    expect(m).not.toBe(TEXT);
    expect(queueDrift(TEXT, m).length).toBeGreaterThan(0);
  });

  it("mutation: the e2e matrix cut on the queue, red", () => {
    const m = TEXT.replace("|| '[1, 2, 3, 4, 5, 6, 7, 8]')) }}", "|| '[1, 2, 3]')) }}");
    expect(queueDrift(TEXT, m)).toContain("merge_group: e2e matrix differs");
  });

  it("mutation: the queue e2e waits for one more job, red", () => {
    const m = TEXT.replace("    needs: [changes, prepare-e2e, pr-e2e-plan, hcloud, client-bundle]", "    needs: [changes, prepare-e2e, pr-e2e-plan, hcloud, client-bundle, gates]");
    expect(queueDrift(TEXT, m)).toContain("push: e2e waits for other jobs");
  });
});
