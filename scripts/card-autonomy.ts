#!/usr/bin/env bun
/**
 * WHO HAD TO STEP IN ON THE CARDS THAT FINISHED —
 * `bun scripts/card-autonomy.ts --from YYYY-MM-DD --to YYYY-MM-DD [--db <file>] [--project <id>] [--summary] [--sample <n>] [--json]`
 *
 * Both days are included, in UTC; `--from`/`--to` also take an instant
 * (`2026-12-23T10:00Z`, `--to` then excluded). Without `--from`, the last 7
 * days. `--sample <n>` prints n cards spread over the classes, with their steps,
 * to check them by hand. The database is opened read-only. The rule lives in
 * `server/services/card-autonomy.ts`.
 */
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { cardAutonomy, INTERVENTION_CLASSES, type Actor, type AutonomyReport, type CardReport, type InterventionClass } from "../server/services/card-autonomy";

const DAY = 86_400_000;

const ACTOR: Record<Actor, string> = { person: "persona", chat: "chat", engine: "motore", unattributed: "non attribuibile" };
const CLASS: Record<InterventionClass, string> = {
  sent_back: "rimando", approval: "verdetto o approvazione", requeue: "rimessa in coda", merge_retry: "unione rilanciata",
  conflict: "conflitto", manual_close: "chiusura a mano", message: "messaggio",
};
const OUTCOME = { alone: "da sola", chat: "con chat o agente", person: "con persona", unattributed: "non attribuibile" };

/** `n` cards taken one class at a time, evenly spaced in time inside each: the same database gives the same cards. */
export function sample(cards: readonly CardReport[], n: number): CardReport[] {
  const groups = (Object.keys(OUTCOME) as CardReport["outcome"][]).map((o) => cards.filter((c) => c.outcome === o));
  const take = groups.map(() => 0);
  let left = Math.min(n, cards.length);
  while (left > 0) {
    groups.forEach((g, i) => { if (left > 0 && take[i]! < g.length) { take[i]!++; left--; } });
  }
  return groups.flatMap((g, i) => Array.from({ length: take[i]! }, (_, k) => g[Math.floor((k * g.length) / take[i]!)]!));
}

export function render(r: AutonomyReport, opts: { summary?: boolean; sample?: number } = {}): string {
  const t = r.totals;
  const lines = [
    `Card finite dal ${r.from} al ${r.to} (escluso).`,
    `  chiuse ${r.funnel.closed} · sottocard ${r.funnel.subtasks} · mai spedite ${r.funnel.neverDispatched} · contate ${r.funnel.counted}`,
    `  da sole ${t.alone} (nessun intervento ${t.aloneNoReview}, sola revisione a orario ${t.aloneClockReview})`,
    `  con chat o agente ${t.chat} · con persona ${t.person} · non attribuibili ${t.unattributed}`,
    `  senza persona né chat note (da sole + non attribuibili) ${t.alone + t.unattributed}`,
    "",
    "Card per classe di intervento (persona / chat / motore / non attribuibile):",
    ...INTERVENTION_CLASSES.map((c) => `  ${CLASS[c]}: ${r.classes[c].person} / ${r.classes[c].chat} / ${r.classes[c].engine} / ${r.classes[c].unattributed}`),
    "",
    "Per board (totale: da sole, con chat o agente, con persona, non attribuibili):",
    ...r.boards.map((b) => `  ${b.projectId} ${b.total}: ${b.alone}, ${b.chat}, ${b.person}, ${b.unattributed}`),
  ];
  if (opts.summary && !opts.sample) return lines.join("\n");
  const cards = opts.sample ? sample(r.cards, opts.sample) : r.cards;
  lines.push("", opts.sample ? `Campione da verificare a mano (${cards.length}):` : "Card per card:");
  for (const c of cards) {
    lines.push(`${c.id.slice(0, 8)} [${OUTCOME[c.outcome]}] ${c.title.slice(0, 80)}`);
    for (const s of c.transitions) lines.push(`    ${s.at} ${s.from}→${s.to}: ${ACTOR[s.actor]}`);
    for (const i of c.interventions) lines.push(`    ${i.at} ${CLASS[i.cls]}: ${ACTOR[i.actor]}`);
  }
  return lines.join("\n");
}

/** `--from`/`--to` days (both included) as a half-open range of instants; throws on a day that does not parse. */
export function window(from: string | undefined, to: string | undefined, now: number): { from: string; to: string } {
  const instant = (s: string) => {
    const ms = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/.test(s) ? Date.parse(s) : NaN;
    return Number.isFinite(ms) ? ms : null;
  };
  const day = (s: string) => {
    const ms = Date.parse(`${s}T00:00:00.000Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || !Number.isFinite(ms)) throw new Error(`not a day (YYYY-MM-DD): ${s}`);
    return ms;
  };
  const end = to ? (instant(to) ?? day(to) + DAY) : now;
  return { from: new Date(from ? (instant(from) ?? day(from)) : end - 7 * DAY).toISOString(), to: new Date(end).toISOString() };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const opt = (n: string): string | undefined => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  const dbPath = opt("db") ?? (process.env.DATA_DIR ? join(process.env.DATA_DIR, "topics.db") : join(import.meta.dir, "..", "data", "topics.db"));
  try {
    const range = window(opt("from"), opt("to"), Date.now());
    const db = new Database(dbPath, { readonly: true });
    const report = cardAutonomy(db, { ...range, projectId: opt("project") });
    console.log(argv.includes("--json") ? JSON.stringify(report) : render(report, { summary: argv.includes("--summary"), sample: Number(opt("sample")) || undefined }));
    db.close();
  } catch (err) {
    console.error(`card-autonomy: ${dbPath}: ${String(err)}`);
    process.exit(2);
  }
}
