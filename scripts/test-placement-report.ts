#!/usr/bin/env bun
/**
 * Read-only: where long test and build runs executed in the last N hours.
 * Usage: bun scripts/test-placement-report.ts <runs.jsonl> [--hours N]
 *          [--lines label=file[::regex]]...
 * `--lines` adds a timestamped text log with no durations (a decision log, a remote-run log):
 * its matching lines are counted, grouped by the regex's first capture group.
 * `TEST_PLACEMENT_LOGS` (newline-separated `label=file[::regex]` specs) supplies the same logs
 * by configuration, so a machine's hook and remote-run logs are read without repeating flags.
 */
import { existsSync, readFileSync } from "node:fs";
import { countLogLines, parseRunLog, summarizePlacement } from "./test-placement-report-lib";

const args = process.argv.slice(2);
const hoursAt = args.indexOf("--hours");
const hours = hoursAt >= 0 ? Number(args[hoursAt + 1]) : 48;
const linesSpecs: string[] = [];
const positional: string[] = [];
for (const spec of (process.env.TEST_PLACEMENT_LOGS ?? "").split("\n")) if (spec.trim()) linesSpecs.push(spec.trim());
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--hours") i++;
  else if (args[i] === "--lines") linesSpecs.push(args[++i] ?? "");
  else if (!args[i]?.startsWith("--")) positional.push(args[i] as string);
}
const file = positional[0];
if (!file || !existsSync(file)) {
  console.error("usage: test-placement-report.ts <runs.jsonl> [--hours N] [--lines label=file[::regex]]...");
  process.exit(2);
}
const now = Date.now();
console.log(`last ${hours} h`);
for (const r of summarizePlacement(parseRunLog(readFileSync(file, "utf8")), now, hours)) {
  console.log(`${r.machine}: ${r.runs} runs, ${Math.round(r.totalSeconds / 60)} min`);
}
for (const spec of linesSpecs) {
  const eq = spec.indexOf("=");
  const label = spec.slice(0, eq);
  const [path = "", regex] = spec.slice(eq + 1).split("::");
  if (eq < 0 || !existsSync(path)) {
    console.error(`missing log: ${path || spec}`);
    process.exit(2);
  }
  const counts = countLogLines(readFileSync(path, "utf8"), now, hours, regex ? new RegExp(regex) : undefined);
  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  console.log(`${label}: ${total} lines, duration not recorded`);
  for (const [k, n] of [...counts].sort((a, b) => b[1] - a[1])) if (k !== "all") console.log(`  ${n}  ${k}`);
}
