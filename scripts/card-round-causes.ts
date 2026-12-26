#!/usr/bin/env bun
/**
 * WHY CARDS GO ANOTHER ROUND — `bun scripts/card-round-causes.ts [--db <file>] [--limit N] [--project <id>] [--created-after <iso>] [--json]`
 *
 * The first round is the work; a later one is a delivery followed by a return to
 * work, and it has a cause. A send-back writes two entries into `in_progress`
 * (review→in_progress, then in_progress→todo→in_progress): it is one round. A
 * delivery is a card that reached review or done, or a note that refused it. The
 * thread of the card holds all of it: the status lines and the notes the server
 * writes when it sends a card back. This probe reads them, read-only, and
 * divides the later rounds by cause, so that the cure follows the biggest one
 * and not the one that is easiest to see.
 *
 * Default: the last `--limit` (100) closed cards. With `--created-after`, the
 * cards created after that moment that reached review or done, oldest first:
 * the set on which a change is judged.
 *
 * THE CAUSE OF A ROUND is the latest signal in the thread since the previous
 * round. What says something about the work (red check, red test, conflict,
 * send-back, red main) beats what only moved the card (restart, wait, cut turn).
 * The server also sends back through the red notes what is not a red: a missing
 * requirement line (D24) and a conflict with main, each counted as itself.
 * A red that names no check is divided by the CI jobs its note names.
 * A green check cancels the reds before it: that red was fixed inside the round.
 * A round with no signal is `unknown`, and its status reasons are listed so the
 * share of unknown can be audited.
 */
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { parseStatusEvent } from "../shared/board";
import {
  DELIVERY_REFUSED_NOTE, isPersonWord, MAIN_RED_NOTE, NODE_PRE_REVIEW_RED_NOTE, RED_BOUNCE_NOTE, REVIEWER_ANSWER_NOTE, SCHEDULED_BOUNCE_NOTE,
} from "../server/services/red-bounce";
import { DELIVERY_STOPPED_NOTE, MERGED_GATE_RED_NOTE, REALIGN_FAILED_NOTE } from "../server/services/rework-notes";

export const CAUSES = ["gate", "test", "red-unnamed", "work-ref", "conflict", "review", "main-ci", "question", "restart", "wait", "turn-cut", "unknown"] as const;
export type Cause = (typeof CAUSES)[number];

const LABELS: Record<Cause, string> = {
  gate: "controllo statico rosso (evitabile)", // allow-italian: the report is read by a person, in Italian
  test: "test rosso",
  "red-unnamed": "check rosso senza nome né job nel thread", // allow-italian: report text
  "work-ref": "riga Req:/Change: mancante (D24)", // allow-italian: report text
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
/** The server's own refusal for a branch that declares no requirement (`work-ref-gate.ts`). */
const WORK_REF_REFUSAL = /\(spec-flow D24/;
/** The words of the conflict refusals that travel inside a red note. */
const CONFLICT_REFUSAL = /conflitto con main|va in conflitto|risolvi il conflitto|non si fonde su main|conflicts with main/i; // allow-italian: the server's own wording

/** The name of the red check a note speaks of, or null when the note does not name it. */
function redCheckName(content: string): string | null {
  const m = /(?:ROSSI\*\*[^:\n]*|Consegna fermata dai controlli automatici): (?:`([^`]+)`|«([^»]+)»)/.exec(content);
  return m?.[1] ?? m?.[2] ?? null;
}

/** The CI jobs a red note names when it names no check, shards folded: `gates+unit`, or null. */
export function redJobs(content: string): string | null {
  const list = /CI di GitHub rossa sul commit consegnato `\w+`: ((?:\*\*[^*\n]+\*\*(?:, )?)+)/.exec(content)?.[1] ?? ""; // allow-italian: the server's own wording
  const jobs = new Set([...list.matchAll(/\*\*([^*\n]+)\*\*/g)].map((m) => m[1]!.replace(/ \(\d+\)$/, "")));
  if (/test unit rossi sulla CI/.test(content)) jobs.add("unit"); // allow-italian: the server's own wording
  if (/passo rosso sulla CI della PR|il job gates è rosso/.test(content)) jobs.add("gates"); // allow-italian: the server's own wording
  if (/e2e rossi sulla CI/.test(content)) jobs.add("e2e"); // allow-italian: the server's own wording
  return jobs.size ? [...jobs].sort().join("+") : null;
}

/** The `gates:fast` step that failed, when the note or the log carries bun's own line. */
export function failedStep(text: string): string | null {
  return /script "([\w:.-]+)" exited with code [1-9]/.exec(text)?.[1] ?? null;
}

function redCause(content: string): Cause {
  const name = redCheckName(content);
  if (/^\s*\(fail\)\s/m.test(content)) return "test";
  if (name) return TEST_CHECK.test(name) ? "test" : "gate";
  // Only a note that names no check: the log of a named one may quote either refusal.
  if (WORK_REF_REFUSAL.test(content)) return "work-ref";
  return CONFLICT_REFUSAL.test(content) ? "conflict" : "red-unnamed";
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
  // The send-back after a red main carries the same red note: it is still the red of main.
  if (RED_NOTES.some((n) => content.startsWith(n))) return content.includes("commit di correzione SOPRA main") ? "main-ci" : redCause(content); // allow-italian: the server's own wording
  if (content.startsWith(REALIGN_FAILED_NOTE)) return "conflict";
  if (content.startsWith(MAIN_RED_NOTE)) return "main-ci";
  if (content.startsWith(SCHEDULED_BOUNCE_NOTE)) return /conflitt/i.test(content) ? "conflict" : "review";
  if (content.startsWith(REVIEWER_ANSWER_NOTE)) return "question";
  return textCause(content);
}

/** The causes the server only says in prose. */
function textCause(text: string): Cause | null {
  if (WORK_REF_REFUSAL.test(text)) return "work-ref";
  if (/conflitt/i.test(text) && !/nessun (file in )?conflitto/i.test(text)) return "conflict";
  if (/CI su main è rossa/i.test(text)) return "main-ci"; // allow-italian: the status text the probe matches
  if (/riavvi|ripartit|Spostata da /i.test(text)) return "restart"; // allow-italian: the server's own wording
  if (/esaurit|in attesa|in pausa|finestra di 5 ore|tetto di spesa|memoria quasi finita/i.test(text)) return "wait"; // allow-italian: the server's own wording
  if (/timeout|nessun output|turno (finito|chiuso|interrotto)|non va in review/i.test(text)) return "turn-cut"; // allow-italian: the server's own wording
  return null;
}

export interface CardRounds {
  /** The work, plus each delivery followed by a return to work. */
  rounds: number;
  /** Entries into `in_progress`, the second leg of a send-back included. */
  entries: number;
  /** One cause for each round after the first. */
  causes: Cause[];
  /** One item for each `red-unnamed` cause: its CI jobs, "" when the note names none. */
  redJobs: string[];
  /** The `gates:fast` steps named by the reds of this card. */
  steps: string[];
  /** Status reasons of the rounds left `unknown`. */
  unexplained: string[];
}

const REFUSALS = [...RED_NOTES, DELIVERY_REFUSED_NOTE];
const isRed = (c: Cause | null) => c === "gate" || c === "test" || c === "red-unnamed";

export function cardRounds(thread: readonly ThreadRow[]): CardRounds {
  const out: CardRounds = { rounds: 0, entries: 0, causes: [], redJobs: [], steps: [], unexplained: [] };
  let status = "";
  let work: Cause | null = null;
  let job: string | null = null;
  let circumstance: Cause | null = null;
  let reasons: string[] = [];
  // Since the last counted round: the card reached review or done, or a delivery was refused before review.
  let delivered = false, refused = false;
  for (const row of thread) {
    const event = row.kind === "status" ? parseStatusEvent(row.content) : null;
    if (row.author === "system") {
      const step = failedStep(row.content);
      if (step) out.steps.push(step);
      if (!event && REFUSALS.some((n) => row.content.startsWith(n))) refused = true;
      if (row.content.startsWith("Checks pre-review verdi")) { // allow-italian: the server's own wording
        refused = false;
        if (isRed(work)) work = job = null;
      }
    }
    const signal = signalOf(row, status);
    if (signal && CIRCUMSTANCE.has(signal)) circumstance = signal;
    // A later note that names no check does not erase the red that did.
    else if (signal && !(signal === "red-unnamed" && (work === "gate" || work === "test"))) {
      job = signal === "red-unnamed" ? redJobs(row.content) ?? (work === signal ? job : null) : null;
      work = signal;
    }
    if (!event) continue;
    status = event.to;
    if (event.reason) reasons.push(event.reason);
    if ([event.from, event.to].some((s) => s === "review" || s === "done")) delivered = true;
    if (event.to !== "in_progress") continue;
    out.entries += 1;
    if (out.rounds > 0 && !delivered && !refused) {
      // Same round. A reason written after its first entry still names it.
      const last = out.causes.at(-1);
      if (work && last && (last === "unknown" || CIRCUMSTANCE.has(last))) {
        if (last === "unknown") out.unexplained.pop();
        out.causes[out.causes.length - 1] = work;
        if (work === "red-unnamed") out.redJobs.push(job ?? "");
      }
    } else {
      out.rounds += 1;
      if (out.rounds > 1) {
        const cause = work ?? circumstance ?? "unknown";
        out.causes.push(cause);
        if (cause === "red-unnamed") out.redJobs.push(job ?? "");
        if (cause === "unknown") out.unexplained.push(reasons.join(" | ") || "(nessuna ragione)"); // allow-italian: report text
      }
      delivered = refused = false;
    }
    work = job = circumstance = null;
    reasons = [];
  }
  return out;
}

export interface RoundStats {
  cards: number;
  firstPass: number;
  meanRounds: number;
  /** Entries into `in_progress` over all the cards: what a count of the status lines would say. */
  entries: number;
  /** The `red-unnamed` rounds divided by CI job ("" = the thread names none). */
  unnamedByJob: Array<{ job: string; rounds: number; cards: number }>;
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
    entries: all.reduce((n, c) => n + c.entries, 0),
    unnamedByJob: ranked(all.flatMap((c) => c.redJobs)).map(([job, rounds]) => ({ job, rounds, cards: all.filter((c) => c.redJobs.includes(job)).length })),
    byCause,
    steps: ranked(all.flatMap((c) => c.steps)),
    deliveredRedOnFastGates: cards.filter(fastGatesRed).map((c) => c.id),
    unexplained: ranked(all.flatMap((c) => c.unexplained)).slice(0, 10),
  };
}

const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "-");

export function render(s: RoundStats): string {
  const later = CAUSES.reduce((n, c) => n + s.byCause[c].rounds, 0);
  const rows = [
    ...CAUSES.filter((c) => c !== "red-unnamed" && s.byCause[c].rounds > 0).map((c) => ({ label: LABELS[c], ...s.byCause[c] })),
    ...s.unnamedByJob.map((r) => ({ ...r, label: r.job ? `check rosso in CI, job ${r.job}` : LABELS["red-unnamed"] })), // allow-italian: report text
  ].sort((a, b) => b.rounds - a.rounds);
  return [
    `${s.cards} card · al primo giro ${s.firstPass} (${pct(s.firstPass, s.cards)}) · giri medi ${s.meanRounds.toFixed(1)} · giri dopo il primo ${later} · ingressi in lavoro ${s.entries}`,
    "",
    "| causa | giri | quota | card |",
    "|---|---:|---:|---:|",
    ...rows.map((r) => `| ${r.label} | ${r.rounds} | ${pct(r.rounds, later)} | ${r.cards} |`),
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
