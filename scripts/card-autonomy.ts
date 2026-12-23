#!/usr/bin/env bun
/**
 * WHO HAD TO STEP IN ON THE CARDS THAT FINISHED —
 * `bun scripts/card-autonomy.ts --from YYYY-MM-DD --to YYYY-MM-DD [--db <file>] [--project <id>] [--summary] [--json]`
 *
 * Both days are included, in UTC. Without `--from`, the last 7 days. The
 * database is opened read-only. The rules live in `server/services/card-autonomy.ts`.
 */
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { cardAutonomy, INTERVENTION_CLASSES, type Actor, type AutonomyReport, type InterventionClass } from "../server/services/card-autonomy";

const DAY = 86_400_000;

const ACTOR: Record<Actor, string> = { person: "persona", chat: "chat", engine: "motore", unattributed: "non attribuibile" };
const CLASS: Record<InterventionClass, string> = {
  sent_back: "rimando", approval: "verdetto o approvazione", requeue: "rimessa in coda", merge_retry: "unione rilanciata",
  conflict: "conflitto", manual_close: "chiusura a mano", message: "messaggio",
};
const OUTCOME = { alone: "da sola", unattributed: "non attribuibile", touched: "con persona o chat" };

export function render(r: AutonomyReport, opts: { summary?: boolean } = {}): string {
  const t = r.totals;
  const lines = [
    `Card finite dal ${r.from} al ${r.to} (escluso).`,
    `  chiuse ${r.funnel.closed} · sottocard ${r.funnel.subtasks} · mai spedite ${r.funnel.neverDispatched} · contate ${r.funnel.counted}`,
    `  da sole ${t.alone} (nessun intervento ${t.aloneNoReview}, sola revisione a orario ${t.aloneClockReview})`,
    `  non attribuibili ${t.unattributed} · senza persona né chat note ${t.alone + t.unattributed} · con persona o chat ${t.touched}`,
    "",
    "Card per classe di intervento (persona / chat / motore / non attribuibile):",
    ...INTERVENTION_CLASSES.map((c) => `  ${CLASS[c]}: ${r.classes[c].person} / ${r.classes[c].chat} / ${r.classes[c].engine} / ${r.classes[c].unattributed}`),
    "",
    "Per board (da sole / totale, non attribuibili):",
    ...r.boards.map((b) => `  ${b.projectId}: ${b.alone}/${b.total}, ${b.unattributed}`),
  ];
  if (opts.summary) return lines.join("\n");
  lines.push("", "Card per card:");
  for (const c of r.cards) {
    lines.push(`${c.id.slice(0, 8)} [${OUTCOME[c.outcome]}] ${c.title.slice(0, 80)}`);
    for (const s of c.transitions) lines.push(`    ${s.at} ${s.from}→${s.to}: ${ACTOR[s.actor]}`);
    for (const i of c.interventions) lines.push(`    ${i.at} ${CLASS[i.cls]}: ${ACTOR[i.actor]}`);
  }
  return lines.join("\n");
}

/** `--from`/`--to` days (both included) as a half-open range of instants; throws on a day that does not parse. */
export function window(from: string | undefined, to: string | undefined, now: number): { from: string; to: string } {
  const day = (s: string) => {
    const ms = Date.parse(`${s}T00:00:00.000Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || !Number.isFinite(ms)) throw new Error(`not a day (YYYY-MM-DD): ${s}`);
    return ms;
  };
  const end = to ? day(to) + DAY : now;
  return { from: new Date(from ? day(from) : end - 7 * DAY).toISOString(), to: new Date(end).toISOString() };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const opt = (n: string): string | undefined => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  const dbPath = opt("db") ?? (process.env.DATA_DIR ? join(process.env.DATA_DIR, "topics.db") : join(import.meta.dir, "..", "data", "topics.db"));
  try {
    const range = window(opt("from"), opt("to"), Date.now());
    const db = new Database(dbPath, { readonly: true });
    const report = cardAutonomy(db, { ...range, projectId: opt("project") });
    console.log(argv.includes("--json") ? JSON.stringify(report) : render(report, { summary: argv.includes("--summary") }));
    db.close();
  } catch (err) {
    console.error(`card-autonomy: ${dbPath}: ${String(err)}`);
    process.exit(2);
  }
}
