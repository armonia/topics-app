#!/usr/bin/env bun
/**
 * scripts/e2e-queue/observe.ts - what the queue selection WOULD have skipped on
 * a merge group that ran the whole tier, and whether a red was among it.
 *
 * It decides nothing: it runs after the shards, in the `e2e-shadow` job
 * (continue-on-error, nothing waits for it), computes the selection of
 * select.ts on the group's diff and reads the Playwright reports the
 * shards left. One record per run goes to `e2e-selection.json` on `ci-state`.
 *
 * USAGE
 *   observe.ts record --head <sha> --reports <dir> --run <url> --out <f.json>
 *   observe.ts merge --state <f.json> --events <dir>     (scripts/e2e-shadow-commit.sh)
 *   observe.ts summary --state <f.json>                  what the switch is decided on
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { PwReport } from "../e2e-shadow.ts";
import { mainBase, selectForRange, type QueueSelection } from "./select.ts";

/** Pieces of the plan a whole tier writes a report for (ci.yml: eight shards, two processes). */
export const EXPECTED_REPORTS = 16;
export const KEEP_RECORDS = 1500;

export interface RedTest {
  file: string;
  title: string;
  project: string;
}

export interface Observation {
  run: string;
  sha: string;
  at: string;
  selection: "full" | "reduced";
  reason?: string;
  reports: number;
  tests: number;
  seconds: number;
  skippedTests: number;
  skippedSeconds: number;
  /** Tests that failed every attempt, in a spec the selection leaves out. */
  redSkipped: RedTest[];
  /** Failed then passed, in a spec left out: noise, kept apart. */
  flakySkipped: RedTest[];
}

type Suite = NonNullable<PwReport["suites"]>[number];

export function observe(
  selection: QueueSelection,
  reports: readonly PwReport[],
  meta: { run: string; sha: string; at: string },
): Observation {
  const skipped = new Set(selection.kind === "reduced" ? selection.skipped.map((f) => f.replace(/^tests\/e2e\//, "")) : []);
  const out: Observation = {
    ...meta,
    selection: selection.kind,
    ...(selection.kind === "full" ? { reason: selection.reason } : {}),
    reports: reports.length,
    tests: 0,
    seconds: 0,
    skippedTests: 0,
    skippedSeconds: 0,
    redSkipped: [],
    flakySkipped: [],
  };
  // The ROOT suite of a report is the spec file; a `test()` written in a helper still belongs to it.
  const walk = (suite: Suite, file: string, path: string[]) => {
    for (const spec of suite.specs ?? []) {
      for (const t of spec.tests ?? []) {
        const seconds = (t.results ?? []).reduce((s, r) => s + ((r as { duration?: number }).duration ?? 0), 0) / 1000;
        out.tests++;
        out.seconds += seconds;
        if (!skipped.has(file)) continue;
        out.skippedTests++;
        out.skippedSeconds += seconds;
        const red = { file, title: [...path, spec.title].filter(Boolean).join(" › "), project: t.projectName ?? "" };
        if (t.status === "unexpected") out.redSkipped.push(red);
        else if (t.status === "flaky") out.flakySkipped.push(red);
      }
    }
    for (const child of suite.suites ?? []) walk(child, file, [...path, child.title ?? ""]);
  };
  for (const report of reports) for (const root of report.suites ?? []) walk(root, root.file ?? root.title ?? "", []);
  out.seconds = Math.round(out.seconds);
  out.skippedSeconds = Math.round(out.skippedSeconds);
  return out;
}

export function mergeObservations(state: readonly Observation[], fresh: readonly Observation[]): Observation[] {
  const byRun = new Map(state.map((o) => [o.run, o]));
  for (const o of fresh) byRun.set(o.run, o);
  return [...byRun.values()].sort((a, b) => a.at.localeCompare(b.at)).slice(-KEEP_RECORDS);
}

/** The numbers the switch is decided on. A run with reports missing proves nothing about reds. */
export function summarize(state: readonly Observation[]): string {
  const complete = state.filter((o) => o.reports >= EXPECTED_REPORTS);
  const reduced = complete.filter((o) => o.selection === "reduced");
  const tests = complete.reduce((s, o) => s + o.tests, 0);
  const skipped = complete.reduce((s, o) => s + o.skippedTests, 0);
  const reds = state.filter((o) => o.redSkipped.length);
  return [
    `runs observed: ${state.length}, with all ${EXPECTED_REPORTS} reports: ${complete.length}, of which reduced: ${reduced.length}`,
    `tests the selection would have skipped: ${skipped} of ${tests} (${tests ? ((100 * skipped) / tests).toFixed(1) : "0.0"}%)`,
    `runs with a red test among the skipped: ${reds.length}`,
    ...reds.flatMap((o) => o.redSkipped.map((r) => `  ${o.run} ${r.file} [${r.project}] ${r.title}`)),
  ].join("\n");
}

function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

function filesUnder(dir: string, name: RegExp): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((f) => name.test(f))
    .map((f) => join(dir, f));
}

export function main(argv: string[]): number {
  const arg = (name: string) => {
    const i = argv.indexOf(name);
    return i < 0 ? "" : (argv[i + 1] ?? "");
  };
  const write = (path: string, value: unknown) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(value, null, 1)}\n`);
  };
  if (argv[0] === "record" && arg("--reports") && arg("--out")) {
    const head = arg("--head") || "HEAD";
    const reports = filesUnder(arg("--reports"), /report-\d+\.json$/)
      .map((f) => readJson<PwReport | null>(f, null))
      .filter((r): r is PwReport => r !== null);
    const base = mainBase(head);
    const selection: QueueSelection = base ? selectForRange(base, head) : { kind: "full", reason: "no merge base with main" };
    const o = observe(selection, reports, { run: arg("--run"), sha: head, at: new Date().toISOString() });
    write(arg("--out"), [o]);
    const line =
      o.selection === "full"
        ? `the selection would have run the whole suite (${o.reason})`
        : `the selection would have skipped ${o.skippedTests} of ${o.tests} tests; red among them: ${o.redSkipped.length}`;
    console.log(`::notice title=e2e queue selection (observation)::${line}; ${o.reports}/${EXPECTED_REPORTS} reports`);
    for (const r of o.redSkipped) console.log(`  red and skipped: ${r.file} [${r.project}] ${r.title}`);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `e2e queue selection (observation only): ${line}\n`);
    return 0;
  }
  if (argv[0] === "merge" && arg("--state") && arg("--events")) {
    const fresh = filesUnder(arg("--events"), /\.json$/)
      .flatMap((f) => {
        const read = readJson<unknown>(f, []);
        return Array.isArray(read) ? (read as Observation[]) : [];
      })
      .filter((o) => typeof o?.run === "string" && typeof o.at === "string");
    write(arg("--state"), mergeObservations(readJson<Observation[]>(arg("--state"), []), fresh));
    return 0;
  }
  if (argv[0] === "summary" && arg("--state")) {
    console.log(summarize(readJson<Observation[]>(arg("--state"), [])));
    return 0;
  }
  console.error("usage: observe.ts record|merge|summary (see the header)");
  return 2;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
