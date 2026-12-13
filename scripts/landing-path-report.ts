#!/usr/bin/env bun
/**
 * THE LANDING PATH, LAST N DAYS: `bun scripts/landing-path-report.ts [--db <file>] [--days N] [--json]`
 *
 * Per card, the time from a green CI to main; median, p90 and the longest waits with their cause.
 * Read-only from the board's database (`server/services/landing-path.ts` writes the marks).
 */
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { landingPathReport, type PathReport } from "../server/services/landing-path";

export function render(r: PathReport): string {
  const m = (n: number | null) => (n === null ? "n/d" : `${n} min`);
  return [
    `Da CI verde a main, ultimi ${r.days} giorni: ${r.cards} card, mediana ${m(r.medianMinutes)}, p90 ${m(r.p90Minutes)}`,
    ...r.longest.map((c, i) => `${i + 1}. ${c.taskId.slice(0, 8)}  ${c.minutes} min  (attesa più lunga ${c.longestWaitMinutes} min: ${c.cause})`),
  ].join("\n");
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const opt = (n: string): string | undefined => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  const dbPath = opt("db") ?? (process.env.DATA_DIR ? join(process.env.DATA_DIR, "topics.db") : join(import.meta.dir, "..", "data", "topics.db"));
  const days = Number(opt("days") ?? 7);
  if (!Number.isFinite(days) || days <= 0) { console.error("--days wants a positive number"); process.exit(2); }
  let db: Database;
  try { db = new Database(dbPath, { readonly: true }); }
  catch (err) { console.error(`cannot open ${dbPath}: ${String(err)}`); process.exit(2); }
  const report = landingPathReport(db, Date.now(), days);
  console.log(argv.includes("--json") ? JSON.stringify(report) : render(report));
}
