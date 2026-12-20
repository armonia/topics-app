#!/usr/bin/env bun
/**
 * Commands of the e2e quarantine (library: scripts/e2e-quarantine.ts).
 *
 *   bun run scripts/e2e-quarantine-cli.ts check [--today YYYY-MM-DD]   exit 1: expired or malformed entry, missing or unreadable list
 *   bun run scripts/e2e-quarantine-cli.ts report <results.json>...     outcome of each listed spec (never fails)
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { check, ISO_DAY, loadQuarantine, outcomes, SPEC_DIR } from "./e2e-quarantine.ts";

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "check") {
  const i = rest.indexOf("--today");
  const today = i >= 0 ? rest[i + 1] : new Date().toISOString().slice(0, 10);
  if (!today || !ISO_DAY.test(today)) {
    console.error("e2e quarantine: --today needs YYYY-MM-DD");
    process.exit(2);
  }
  let entries;
  try {
    entries = loadQuarantine();
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }
  const r = check(entries, today, (s) => existsSync(resolve(SPEC_DIR, s)));
  for (const l of r.lines) (r.code ? console.error : console.log)(l);
  process.exit(r.code);
} else if (cmd === "report") {
  let entries: ReturnType<typeof loadQuarantine> = [];
  try {
    entries = loadQuarantine();
  } catch (err) {
    console.log(`::warning title=e2e quarantine::${(err as Error).message}`);
  }
  const seen = new Map<string, Record<string, number>>();
  for (const f of rest) {
    try {
      for (const [spec, row] of outcomes(JSON.parse(readFileSync(f, "utf8")), entries)) {
        const totals = seen.get(spec) ?? {};
        for (const [k, v] of Object.entries(row)) totals[k] = (totals[k] ?? 0) + v;
        seen.set(spec, totals);
      }
    } catch (err) {
      console.log(`::warning title=e2e quarantine::cannot read ${f}: ${(err as Error).message}`);
    }
  }
  let any = false;
  for (const e of entries) {
    const row = seen.get(e.spec);
    if (!row) continue;
    any = true;
    const text = Object.entries(row).map(([k, v]) => `${v} ${k}`).join(", ");
    console.log(`e2e quarantine: ${e.spec} (expires ${e.expires}, card ${e.card}): ${text}`);
  }
  if (!any) console.log("e2e quarantine: no quarantined spec in the report(s) given (another shard runs them).");
  process.exit(0);
} else {
  console.error("usage: e2e-quarantine-cli.ts check [--today YYYY-MM-DD] | report <results.json>...");
  process.exit(2);
}
