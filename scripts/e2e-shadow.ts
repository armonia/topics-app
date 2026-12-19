#!/usr/bin/env bun
/**
 * THE SHADOW QUARANTINE OF E2E: IT ONLY RECORDS, NO OUTCOME OF CI DEPENDS ON IT.
 *
 * WHY. Unit tests and gates have a quarantine (scripts/ci-quarantine.ts); e2e has none and goes red
 * about 84 times a week. Before turning one on, the numbers must say it is justified: for 48 hours it
 * only watches. An e2e test that fails and then passes on a retry of the SAME commit (Playwright calls
 * it `flaky`) is written down, with its file, title, project, attempts and last error.
 *
 * WHAT IT NEVER DOES: it never reads or writes `quarantine.json`, never changes an exit code of the
 * suite, never skips a test. `record` always exits 0; an unreadable report is "nothing seen".
 *
 * USAGE
 *   bun run scripts/e2e-shadow.ts record --reports DIR --sha S --run URL --shard N --out FILE
 *   bun run scripts/e2e-shadow.ts merge --state e2e-shadow.json --events DIR [--now ISO]   (prints the next state)
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** One e2e test that failed and then passed on the same commit. */
export interface ShadowFlake {
  file: string;
  title: string;
  project: string;
  /** Results of the test in all (first run plus retries). */
  attempts: number;
  /** How many of them were red. */
  failedAttempts: number;
  /** The first red's message, trimmed. */
  error: string;
  sha: string;
  run: string | null;
  shard: string | null;
  at: string;
}

export interface ShadowState { flakes: ShadowFlake[]; since: string }

export const SHADOW_MAX_FLAKES = 2000;
export const SHADOW_KEEP_DAYS = 14;
const ERROR_MAX = 600;

// Only the fields read are named; the index signature lets the real report carry all the others.
interface PwResult { status?: string; retry?: number; error?: { message?: string }; errors?: Array<{ message?: string }>; [k: string]: unknown }
interface PwTest { projectName?: string; status?: string; results?: PwResult[]; [k: string]: unknown }
interface PwSpec { title?: string; file?: string; tests?: PwTest[]; [k: string]: unknown }
interface PwSuite { title?: string; file?: string; specs?: PwSpec[]; suites?: PwSuite[]; [k: string]: unknown }
export interface PwReport { suites?: PwSuite[]; [k: string]: unknown }

const RED = new Set(["failed", "timedOut", "interrupted"]);
// biome-ignore lint/suspicious/noControlCharactersInRegex: strips the ANSI colour codes Playwright puts in messages
const ANSI = /\u001b\[[0-9;]*m/g;
const clean = (s: string): string => { const t = s.replace(ANSI, "").trim(); return t.length > ERROR_MAX ? `${t.slice(0, ERROR_MAX)}…` : t; };

/** A test is flaky when a result is red and the LAST result is green: the same commit, both outcomes. */
function flakyOf(t: PwTest): { attempts: number; failed: number; error: string } | null {
  const results = t.results ?? [];
  if (results.length < 2) return null;
  const failed = results.filter((r) => r.status !== undefined && RED.has(r.status));
  if (!failed.length || results[results.length - 1]?.status !== "passed") return null;
  const first = failed[0]!;
  const msg = first.error?.message ?? first.errors?.[0]?.message ?? "";
  return { attempts: results.length, failed: failed.length, error: clean(msg) };
}

/** Every flaky test of one Playwright JSON report (the real shape: suites > specs > tests > results). */
export function extractFlakes(report: PwReport, ctx: { sha: string; run: string | null; shard: string | null; now: Date }): ShadowFlake[] {
  const out: ShadowFlake[] = [];
  const walk = (suite: PwSuite, file: string): void => {
    const f = suite.file ?? file;
    for (const spec of suite.specs ?? []) {
      for (const t of spec.tests ?? []) {
        const fl = flakyOf(t);
        if (fl) out.push({ file: spec.file ?? f, title: spec.title ?? "", project: t.projectName ?? "", attempts: fl.attempts, failedAttempts: fl.failed, error: fl.error, sha: ctx.sha, run: ctx.run, shard: ctx.shard, at: ctx.now.toISOString() });
      }
    }
    for (const s of suite.suites ?? []) walk(s, f);
  };
  for (const s of report.suites ?? []) walk(s, "");
  return out;
}

/** Append `events` to the state: oldest dropped past the age and the cap. Pure; never throws. */
export function mergeShadow(state: ShadowState | null, events: ShadowFlake[], now: Date): ShadowState {
  const keepFrom = now.getTime() - SHADOW_KEEP_DAYS * 86_400_000;
  const known = state?.flakes ?? [];
  const seen = new Set(known.map((e) => `${e.run}|${e.file}|${e.title}|${e.project}`));
  const fresh = events.filter((e) => !seen.has(`${e.run}|${e.file}|${e.title}|${e.project}`));
  const flakes = [...known, ...fresh].filter((e) => Date.parse(e.at) >= keepFrom).slice(-SHADOW_MAX_FLAKES);
  return { since: state?.since ?? now.toISOString(), flakes };
}

function readJson<T>(path: string): T | null {
  try { return JSON.parse(readFileSync(path, "utf8")) as T; } catch { return null; }
}

function flag(argv: string[], name: string): string | null {
  const i = argv.indexOf(name);
  return i >= 0 ? (argv[i + 1] ?? null) : null;
}

function main(argv: string[]): number {
  const cmd = argv[0];
  if (cmd === "record") {
    const dir = flag(argv, "--reports") ?? "";
    const out = flag(argv, "--out");
    const ctx = { sha: flag(argv, "--sha") ?? "", run: flag(argv, "--run"), shard: flag(argv, "--shard"), now: new Date() };
    const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")) : [];
    const flakes = files.flatMap((f) => { const r = readJson<PwReport>(join(dir, f)); return r ? extractFlakes(r, ctx) : []; });
    console.log(`e2e-shadow: ${flakes.length} flaky seen in ${files.length} reports (only recorded, no outcome changes)`);
    if (out && flakes.length) { mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, `${JSON.stringify(flakes, null, 2)}\n`); }
    return 0;
  }
  if (cmd === "merge") {
    const statePath = flag(argv, "--state") ?? "";
    const dir = flag(argv, "--events") ?? "";
    const now = new Date(flag(argv, "--now") ?? Date.now());
    const events = (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")) : []).flatMap((f) => readJson<ShadowFlake[]>(join(dir, f)) ?? []);
    const next = mergeShadow(readJson<ShadowState>(statePath), Array.isArray(events) ? events : [], now);
    writeFileSync(statePath, `${JSON.stringify(next, null, 2)}\n`);
    console.log(`e2e-shadow: ${next.flakes.length} flaky recorded since ${next.since}`);
    return 0;
  }
  console.error("e2e-shadow: record | merge");
  return 2;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
