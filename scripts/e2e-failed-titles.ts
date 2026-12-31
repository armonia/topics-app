#!/usr/bin/env bun
/**
 * scripts/e2e-failed-titles.ts - the names of the red tests, from one or more
 * Playwright `results.json`.
 *
 * WHY IT EXISTS. The nightly's reporting worked and nobody read it: issue #31
 * stayed open from 01/09 collecting EIGHTEEN identical comments, one per night,
 * each saying "open the run and look at the per-shard jobs". Eighteen
 * invitations to redo the same investigation, and not one of them naming the
 * test that fell - always the same one, and it took a hand census on 19/09 to
 * find out.
 *
 * A warning that does not say what is broken makes its reader redo the
 * diagnosis every time, which is exactly how it stops being read.
 *
 * WHAT IT PRINTS: one line per failed test, `file:line > title`, sorted and
 * deduplicated (the same test can fall on several shards), with a ceiling
 * because a forty-line list inside an issue is noise again.
 *
 *   bun run scripts/e2e-failed-titles.ts <dir-or-file...>
 *
 * `--json <file>` also writes the night's outcome for the board (`nightly-red.json` on `ci-state`,
 * read by native/server-review/src/ci/nightly.rs): every red with its file, never capped. The run is
 * taken from the GitHub environment and NIGHTLY_RESULT / NIGHTLY_STARTED_AT.
 *
 * ALWAYS exits 0: it informs, it does not judge. Red or green is decided by the
 * job that ran the tests, and a failure here must not stop the reporting.
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const MAX_LINES = 40;

/** Every `results.json` under the given paths, at any depth. */
function findFiles(paths: string[]): string[] {
  const out: string[] = [];
  const visit = (p: string, depth = 0): void => {
    if (depth > 6) return; // an artifact tree is never this deep
    let st;
    try { st = statSync(p); } catch { return; }
    if (st.isFile()) {
      if (p.endsWith(".json")) out.push(p);
      return;
    }
    if (!st.isDirectory()) return;
    let entries: string[] = [];
    try { entries = readdirSync(p); } catch { return; }
    for (const e of entries) visit(join(p, e), depth + 1);
  };
  for (const p of paths) visit(p);
  return out;
}

interface Spec {
  title?: string;
  file?: string;
  line?: number;
  ok?: boolean;
  tests?: Array<{ status?: string; results?: Array<{ status?: string }> }>;
}
interface Suite {
  title?: string;
  file?: string;
  specs?: Spec[];
  suites?: Suite[];
}

/**
 * A test counts as red when its FINAL status is neither passed nor skipped.
 * The entry's `status` is what is read, not the individual attempt: a test that
 * went green on the second try is NOT a red, and listing it would send
 * somebody hunting a defect that is not there.
 */
interface Red { file: string; line: number; title: string }

function collect(suite: Suite, out: Map<string, Red>): void {
  for (const spec of suite.specs ?? []) {
    const red = (spec.tests ?? []).some((t) => {
      const st = t.status ?? "";
      // `flaky` is NOT a red: it means the retry passed. The first version of
      // this line counted it, and the test rejected that version - which is the
      // worst case for a warning, because it sends somebody hunting a defect
      // that is not there and teaches them to distrust the list.
      return st !== "expected" && st !== "skipped" && st !== "flaky";
    });
    if (!red) continue;
    const file = spec.file ?? suite.file ?? "?";
    const line = spec.line ? `:${spec.line}` : "";
    const title = spec.title ?? "(untitled)";
    out.set(`${file}${line} > ${title}`, { file, line: spec.line ?? 0, title });
  }
  for (const s of suite.suites ?? []) collect(s, out);
}

const args = process.argv.slice(2);
const jsonAt = args.indexOf("--json");
const jsonOut = jsonAt >= 0 ? args.splice(jsonAt, 2)[1] : null;
if (args.length === 0) {
  console.log("(no path given)");
  process.exit(0);
}

const found = new Map<string, Red>();
let read = 0;
for (const f of findFiles(args)) {
  try {
    const data = JSON.parse(readFileSync(f, "utf8")) as { suites?: Suite[] };
    for (const s of data.suites ?? []) collect(s, found);
    read++;
  } catch {
    /* a truncated artifact must not silence the others */
  }
}

if (jsonOut) {
  const env = process.env;
  writeFileSync(jsonOut, `${JSON.stringify({
    runId: env.GITHUB_RUN_ID ?? "",
    url: `${env.GITHUB_SERVER_URL ?? "https://github.com"}/${env.GITHUB_REPOSITORY ?? ""}/actions/runs/${env.GITHUB_RUN_ID ?? ""}`,
    sha: env.GITHUB_SHA ?? "",
    at: env.NIGHTLY_STARTED_AT || new Date().toISOString(),
    result: env.NIGHTLY_RESULT === "success" ? "success" : "failure",
    reds: env.NIGHTLY_RESULT === "success" ? [] : [...found.values()],
  }, null, 2)}\n`);
}

if (read === 0) {
  console.log("(no readable results.json)");
  process.exit(0);
}
if (found.size === 0) {
  // This happens for real: a shard that dies mid-run writes no outcomes, and
  // the job fails without any TEST being red. Saying so is information, not a
  // hole: it sends the reader after a crash instead of an assertion.
  console.log("(no red test in the outcomes: did the shard die before writing them?)");
  process.exit(0);
}

const lines = [...found.keys()].sort();
for (const r of lines.slice(0, MAX_LINES)) console.log(r);
if (lines.length > MAX_LINES) console.log(`... and ${lines.length - MAX_LINES} more`);
