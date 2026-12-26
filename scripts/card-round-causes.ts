#!/usr/bin/env bun
/**
 * WHY CARDS GO ANOTHER ROUND — `bun scripts/card-round-causes.ts [--db <file>] [--limit N] [--project <id>] [--created-after <iso>] [--json]`
 *
 * A round is one entry of a card into `in_progress`; the first is the work, each
 * later one has a cause. The thread of the card already holds it: the status
 * lines and the notes the server writes when it sends a card back. This probe
 * reads them, read-only, and divides the later rounds by cause, so that the cure
 * follows the biggest one and not the one that is easiest to see.
 *
 * Default: the last `--limit` (100) closed cards. With `--created-after`, the
 * cards created after that moment that reached review or done, oldest first:
 * the set on which a change is judged.
 *
 * THE CAUSE OF A ROUND is the latest signal in the thread since the previous
 * round. What says something about the work (red check, red test, conflict,
 * send-back, red main) beats what only moved the card (restart, wait, cut turn).
 * A green check cancels the reds before it: that red was fixed inside the round.
 * A round with no signal is `unknown`, and its status reasons are listed so the
 * share of unknown can be audited.
 */
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { parseStatusEvent } from "../shared/board";
import {
  isPersonWord, MAIN_RED_NOTE, NODE_PRE_REVIEW_RED_NOTE, RED_BOUNCE_NOTE, REVIEWER_ANSWER_NOTE, SCHEDULED_BOUNCE_NOTE,
} from "../server/services/red-bounce";
import { DELIVERY_STOPPED_NOTE, MERGED_GATE_RED_NOTE, REALIGN_FAILED_NOTE } from "../server/services/rework-notes";

export const CAUSES = ["gate", "test", "red-unnamed", "conflict", "review", "main-ci", "question", "restart", "wait", "turn-cut", "unknown"] as const;
export type Cause = (typeof CAUSES)[number];

const LABELS: Record<Cause, string> = {
  gate: "controllo statico rosso (evitabile)", // allow-italian: the report is read by a person, in Italian
  test: "test rosso",
  "red-unnamed": "check rosso senza nome nel thread", // allow-italian: report text
  conflict: "conflitto con main", // allow-italian: report text
  review: "bocciatura del revisore o di una persona", // allow-italian: report text
  "main-ci": "CI rossa su main dopo il land", // allow-italian: report text
  question: "risposta a una domanda dell'agente", // allow-italian: report text
  restart: "riavvio o cambio macchina", // allow-italian: report text
  wait: "attesa di quota, slot o risorse", // allow-italian: report text
  "turn-cut": "turno finito senza consegna", // allow-italian: report text
  unknown: "nessun segnale nel thread", // allow-italian: report text
};

export interface ThreadRow { author: string | null; kind: string | null; origin: string | null; content: string }

/** Causes that only moved the card: a cause about the work outranks them inside the same round. */
const CIRCUMSTANCE: ReadonlySet<Cause> = new Set<Cause>(["restart", "wait", "turn-cut"]);

const TEST_CHECK = /unit|e2e|test/i;

/** The name of the red check a note speaks of, or null when the note does not name it. */
function redCheckName(content: string): string | null {
  const m = /(?:ROSSI\*\*[^:\n]*|Consegna fermata dai controlli automatici): (?:`([^`]+)`|«([^»]+)»)/.exec(content);
  return m?.[1] ?? m?.[2] ?? null;
}

/** The `gates:fast` step that failed, when the note or the log carries bun's own line. */
export function failedStep(text: string): string | null {
  return /script "([\w:.-]+)" exited with code [1-9]/.exec(text)?.[1] ?? null;
}

function redCause(content: string): Cause {
  const name = redCheckName(content);
  if (/^\s*\(fail\)\s/m.test(content)) return "test";
  if (!name) return "red-unnamed";
  return TEST_CHECK.test(name) ? "test" : "gate";
}

const RED_NOTES = [RED_BOUNCE_NOTE, NODE_PRE_REVIEW_RED_NOTE, DELIVERY_STOPPED_NOTE, "**Checks pre-review ROSSI", MERGED_GATE_RED_NOTE];

/** What one row of the thread says about why the card moves; `status` is where the card stood when it was written. */
export function signalOf(row: ThreadRow, status: string): Cause | null {
  const { content } = row;
  const event = row.kind === "status" ? parseStatusEvent(content) : null;
  if (event) {
    if (event.from === "review" && event.to !== "done" && event.to !== "review" && row.author !== "system") return "review";
    return event.reason ? textCause(event.reason) : null;
  }
  if (isPersonWord(row)) return status === "review" ? "review" : null;
  if (row.author !== "system") return null;
  // The node's refusal and the bounce wrap the check's own text, so the name is inside them.
  if (RED_NOTES.some((n) => content.startsWith(n))) return redCause(content);
  if (content.startsWith(REALIGN_FAILED_NOTE)) return "conflict";
  if (content.startsWith(MAIN_RED_NOTE)) return "main-ci";
  if (content.startsWith(SCHEDULED_BOUNCE_NOTE)) return /conflitt/i.test(content) ? "conflict" : "review";
  if (content.startsWith(REVIEWER_ANSWER_NOTE)) return "question";
  return textCause(content);
}

/** The causes the server only says in prose. */
function textCause(text: string): Cause | null {
  if (/conflitt/i.test(text) && !/nessun (file in )?conflitto/i.test(text)) return "conflict";
  if (/CI su main è rossa/i.test(text)) return "main-ci"; // allow-italian: the status text the probe matches
  if (/riavvi|ripartit|Spostata da /i.test(text)) return "restart"; // allow-italian: the server's own wording
  if (/esaurit|in attesa|in pausa|finestra di 5 ore|tetto di spesa|memoria quasi finita/i.test(text)) return "wait"; // allow-italian: the server's own wording
  if (/timeout|nessun output|turno (finito|chiuso|interrotto)|non va in review/i.test(text)) return "turn-cut"; // allow-italian: the server's own wording
  return null;
}

export interface CardRounds {
  /** Entries into `in_progress`. */
  rounds: number;
  /** One cause for each round after the first. */
  causes: Cause[];
  /** The `gates:fast` steps named by the reds of this card. */
  steps: string[];
  /** Status reasons of the rounds left `unknown`. */
  unexplained: string[];
}

export function cardRounds(thread: readonly ThreadRow[]): CardRounds {
  const out: CardRounds = { rounds: 0, causes: [], steps: [], unexplained: [] };
  let status = "";
  let work: Cause | null = null;
  let circumstance: Cause | null = null;
  let reasons: string[] = [];
  for (const row of thread) {
    const event = row.kind === "status" ? parseStatusEvent(row.content) : null;
    const step = row.author === "system" ? failedStep(row.content) : null;
    if (step) out.steps.push(step);
    if (row.author === "system" && row.content.startsWith("Checks pre-review verdi") && (work === "gate" || work === "test" || work === "red-unnamed")) work = null; // allow-italian: the server's own wording
    const signal = signalOf(row, status);
    if (signal) {
      if (CIRCUMSTANCE.has(signal)) circumstance = signal;
      else work = signal;
    }
    if (!event) continue;
    status = event.to;
    if (event.reason) reasons.push(event.reason);
    if (event.to !== "in_progress") continue;
    out.rounds += 1;
    if (out.rounds > 1) {
      const cause = work ?? circumstance ?? "unknown";
      out.causes.push(cause);
      if (cause === "unknown") out.unexplained.push(reasons.join(" | ") || "(nessuna ragione)"); // allow-italian: report text
    }
    work = circumstance = null;
    reasons = [];
  }
  return out;
}

export interface RoundStats {
  cards: number;
  firstPass: number;
  meanRounds: number;
  /** Rounds after the first, and how many cards had at least one of that cause. */
  byCause: Record<Cause, { rounds: number; cards: number }>;
  /** Red `gates:fast` steps over all the threads, most frequent first. */
  steps: Array<[string, number]>;
  /** Cards whose delivered commit is the one a `gates:fast` check is red on. */
  deliveredRedOnFastGates: string[];
  unexplained: Array<[string, number]>;
}

interface CardRow { id: string; delivery_commit: string | null; checks_state: string | null; checks_commit: string | null; checks_json: string | null }

function fastGatesRed(card: CardRow): boolean {
  const delivered = card.delivery_commit, measured = card.checks_commit;
  if (card.checks_state !== "fail" || !delivered || !measured) return false;
  if (!delivered.startsWith(measured) && !measured.startsWith(delivered)) return false;
  try {
    const runs = JSON.parse(card.checks_json ?? "[]") as Array<{ name?: string; ok?: boolean; notMeasured?: boolean; timedOut?: boolean }>;
    return runs.some((r) => r.name === "gates:fast" && !r.ok && !r.notMeasured && !r.timedOut);
  } catch { return false; }
}

const ranked = (items: readonly string[]): Array<[string, number]> => {
  const counts = new Map<string, number>();
  for (const i of items) counts.set(i, (counts.get(i) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
};

export function roundStats(db: Database, opts: { limit: number; projectId?: string; createdAfter?: string }): RoundStats {
  const columns = "t.id, t.delivery_commit, t.checks_state, t.checks_commit, t.checks_json";
  const worked = "EXISTS (SELECT 1 FROM task_comments c WHERE c.task_id = t.id AND c.kind = 'status' AND c.content LIKE '%→in_progress%')";
  const cards = (opts.createdAfter
    ? db.query(
        `SELECT ${columns} FROM tasks t WHERE t.status IN ('review', 'done') AND t.created_at > ?1 AND (?2 IS NULL OR t.project_id = ?2)
         AND ${worked} ORDER BY t.created_at ASC LIMIT ?3`,
      ).all(opts.createdAfter, opts.projectId ?? null, opts.limit)
    : db.query(
        `SELECT ${columns} FROM tasks t WHERE t.status = 'done' AND (?1 IS NULL OR t.project_id = ?1)
         AND ${worked} ORDER BY t.completed_at DESC LIMIT ?2`,
      ).all(opts.projectId ?? null, opts.limit)) as CardRow[];
  const thread = db.query("SELECT author, kind, origin, content FROM task_comments WHERE task_id = ? ORDER BY created_at, rowid");
  const all = cards.map((card) => cardRounds(thread.all(card.id) as ThreadRow[]));
  const byCause = Object.fromEntries(CAUSES.map((cause) => [cause, {
    rounds: all.reduce((n, c) => n + c.causes.filter((x) => x === cause).length, 0),
    cards: all.filter((c) => c.causes.includes(cause)).length,
  }])) as RoundStats["byCause"];
  return {
    cards: cards.length,
    firstPass: all.filter((c) => c.rounds === 1).length,
    meanRounds: cards.length ? all.reduce((n, c) => n + c.rounds, 0) / cards.length : 0,
    byCause,
    steps: ranked(all.flatMap((c) => c.steps)),
    deliveredRedOnFastGates: cards.filter(fastGatesRed).map((c) => c.id),
    unexplained: ranked(all.flatMap((c) => c.unexplained)).slice(0, 10),
  };
}

const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "-");

export function render(s: RoundStats): string {
  const later = CAUSES.reduce((n, c) => n + s.byCause[c].rounds, 0);
  const rows = CAUSES.filter((c) => s.byCause[c].rounds > 0).sort((a, b) => s.byCause[b].rounds - s.byCause[a].rounds);
  return [
    `${s.cards} card · al primo giro ${s.firstPass} (${pct(s.firstPass, s.cards)}) · giri medi ${s.meanRounds.toFixed(1)} · giri dopo il primo ${later}`,
    "",
    "| causa | giri | quota | card |",
    "|---|---:|---:|---:|",
    ...rows.map((c) => `| ${LABELS[c]} | ${s.byCause[c].rounds} | ${pct(s.byCause[c].rounds, later)} | ${s.byCause[c].cards} |`),
    "",
    `Consegne col commit consegnato rosso su gates:fast: ${s.deliveredRedOnFastGates.length}`,
    ...(s.steps.length ? ["Passi rossi nominati nei thread: " + s.steps.map(([name, n]) => `${name} ${n}`).join(", ")] : []), // allow-italian: report text
    ...(s.unexplained.length ? ["Ragioni dei giri senza segnale:", ...s.unexplained.map(([why, n]) => `  ${n}× ${why}`)] : []), // allow-italian: report text
  ].join("\n");
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const opt = (n: string): string | undefined => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  const dbPath = opt("db") ?? (process.env.DATA_DIR ? join(process.env.DATA_DIR, "topics.db") : join(import.meta.dir, "..", "data", "topics.db"));
  const limit = Number(opt("limit") ?? (opt("created-after") ? 50 : 100));
  if (!Number.isInteger(limit) || limit <= 0) { console.error("--limit wants a positive integer"); process.exit(2); }
  let db: Database;
  try { db = new Database(dbPath, { readonly: true }); }
  catch (err) { console.error(`cannot open ${dbPath}: ${String(err)}`); process.exit(2); }
  const stats = roundStats(db, { limit, projectId: opt("project"), createdAfter: opt("created-after") });
  console.log(argv.includes("--json") ? JSON.stringify(stats) : render(stats));
}
