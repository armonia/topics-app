#!/usr/bin/env bun
/**
 * Records how long EVERY spec file took, so the shards can be balanced.
 *
 * WHY IT IS NEEDED. Playwright's `--shard=i/N` splits the files by TEST COUNT,
 * not by duration - it has no way of knowing what they cost. Measured on the
 * 30/07 run over 4 shards: 193s, 326s, 186s, 209s. Wall-clock is the maximum,
 * so the suite took 326 seconds while three machines out of four sat idle
 * waiting. With the durations known, LPT packing (`e2e-plan-shards.ts`) brings
 * the shards to within a few seconds of one another.
 *
 * HOW TO USE IT
 *   bun run scripts/e2e-record-durations.ts "$E2E_SHARD_OUT_DIR"/report-*.json
 *   bun run scripts/e2e-record-durations.ts test-results/uat-report.json
 *
 * MIND THE PATH. Until 25/08 this line read
 * `test-results/shard-*\/results.json`, which `e2e-shards.sh` no longer writes -
 * but those files STILL EXIST, days old. Following the old line does not fail:
 * it rebalances the plan on measurements from a different run, and the
 * imbalance that comes out of it looks like noise from the machine.
 *
 * Writes `scripts/e2e-durations.json`, which IS COMMITTED: without it the plan
 * would restart from scratch at every checkout and whoever launched the suite
 * first would pay the imbalance all over again. It is a heuristic, not a
 * contract - a missing or stale file breaks nothing (see the fallback in
 * `e2e-plan-shards.ts`).
 *
 * FROM A PARTIAL RUN: files not present in the JSON keep the duration they
 * already had. Recording one pass over five specs does not erase the other 103.
 *
 * OPTIONS
 *   --out <file>   write there instead of `scripts/e2e-durations.json` (the merge queue keeps its own).
 *   --smooth       a file already measured moves halfway to the new time: one run on a slow machine
 *                  (30% between two runners of the same group) must not reshuffle the whole plan.
 */

import { readFileSync, writeFileSync, existsSync } from "fs";
import { resolve, dirname } from "path";


type PlaywrightJson = {
  suites?: PwSuite[];
};
type PwSuite = {
  file?: string;
  suites?: PwSuite[];
  specs?: Array<{
    file?: string;
    tests?: Array<{ results?: Array<{ duration?: number }> }>;
  }>;
};

/**
 * Sums per file the milliseconds of EVERY attempt (retries cost real time). The file is the ROOT suite's,
 * the one a shard runs: `spec.file` is where `test()` is written, a helper when a spec calls a function
 * that declares tests, and the plan knows no helper (same rule as specFilesFromList in e2e-plan-shards.ts).
 */
export function collect(json: PlaywrightJson, into: Map<string, number>): void {
  const walk = (suite: PwSuite, file: string | undefined) => {
    for (const child of suite.suites ?? []) walk(child, file ?? child.file);
    for (const spec of suite.specs ?? []) {
      if (!file) continue;
      for (const t of spec.tests ?? [])
        for (const r of t.results ?? [])
          into.set(file, (into.get(file) ?? 0) + (r.duration ?? 0));
    }
  };
  for (const s of json.suites ?? []) walk(s, s.file);
}

/** The new table: files not measured keep their time, measured ones take the new one (or half the step). */
export function mergeDurations(previous: Record<string, number>, totals: ReadonlyMap<string, number>, smooth: boolean): Record<string, number> {
  const merged: Record<string, number> = { ...previous };
  for (const [file, ms] of totals) {
    const now = ms / 1000;
    const before = previous[file];
    merged[file] = Math.round((smooth && before ? (before + now) / 2 : now) * 10) / 10; // seconds, 1 decimal
  }
  return Object.fromEntries(Object.entries(merged).sort(([a], [b]) => a.localeCompare(b)));
}

if (import.meta.main) main(process.argv.slice(2));

function main(argv: string[]): void {
  const outAt = argv.indexOf("--out");
  const outArg = outAt >= 0 ? argv[outAt + 1] : undefined;
  if (outAt >= 0 && !outArg) {
    console.error("[durations] --out needs a file");
    process.exit(2);
  }
  const OUT = outArg ? resolve(outArg) : resolve(import.meta.dir, "e2e-durations.json");
  const smooth = argv.includes("--smooth");
  const inputs = argv.filter((a, i) => a !== "--smooth" && a !== "--out" && (outAt < 0 || i !== outAt + 1));
  if (inputs.length === 0) {
    console.error(
      "uso: bun run scripts/e2e-record-durations.ts <results.json> [results.json …]\n" +
        "     (use $E2E_SHARD_OUT_DIR/report-*.json from the run directory printed by ./scripts/e2e-shards.sh)",
    );
    process.exit(2);
  }

  const totals = new Map<string, number>();
  let read = 0;
  for (const path of inputs) {
    if (!existsSync(path)) {
      console.error(`[durations] salto ${path}: non esiste`);
      continue;
    }
    try {
      collect(JSON.parse(readFileSync(path, "utf8")) as PlaywrightJson, totals);
      read++;
    } catch (err) {
      console.error(`[durations] salto ${path}: JSON illeggibile (${(err as Error).message})`);
    }
  }

  if (read === 0 || totals.size === 0) {
    console.error("[durations] nessun risultato utilizzabile — non scrivo nulla.");
    process.exit(1);
  }

  // Merge onto the existing file: a partial run updates only the files it saw.
  const previous: Record<string, number> = existsSync(OUT)
    ? (JSON.parse(readFileSync(OUT, "utf8")) as Record<string, number>)
    : {};

  const merged = mergeDurations(previous, totals, smooth);
  writeFileSync(OUT, JSON.stringify(merged, null, 2) + "\n");

  const updated = totals.size;
  const kept = Object.keys(merged).length - updated;
  const total = Object.values(merged).reduce((a, b) => a + b, 0);
  console.log(
    `[durations] ${OUT.replace(dirname(import.meta.dir) + "/", "")}: ` +
      `${updated} file aggiornati, ${kept} conservati, ${Object.keys(merged).length} in totale ` +
      `(${total.toFixed(0)}s di lavoro).`,
  );
}
