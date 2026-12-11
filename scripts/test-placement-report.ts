#!/usr/bin/env bun
/**
 * Read-only: where long test and build runs executed in the last N hours.
 * Usage: bun scripts/test-placement-report.ts <runs.jsonl> [--hours N]
 */
import { readFileSync } from "node:fs";
import { parseRunLog, summarizePlacement } from "./test-placement-report-lib";

const args = process.argv.slice(2);
const hoursIndex = args.indexOf("--hours");
const file = args.find((a, i) => !a.startsWith("--") && (hoursIndex < 0 || i !== hoursIndex + 1));
if (!file) {
  console.error("usage: test-placement-report.ts <runs.jsonl> [--hours N]");
  process.exit(2);
}
const hi = args.indexOf("--hours");
const hours = hi >= 0 ? Number(args[hi + 1]) : 48;
const rows = summarizePlacement(parseRunLog(readFileSync(file, "utf8")), Date.now(), hours);
console.log(`last ${hours} h`);
for (const r of rows) console.log(`${r.machine}: ${r.runs} runs, ${Math.round(r.totalSeconds / 60)} min`);
