/**
 * A mixed set of cards in review, one for every way the server can answer «whose is it»: the seed of the parity of
 * `reviewPlace`. Each card carries the code it must get, so an answer both sides get wrong the same way is still red.
 */
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { runMigrations } from "../../../scripts/lib/db/db";
import { scheduledReviewCmd } from "../../../shared/land-stops";
import { insert, type Answers } from "./query-bench";

type Cell = string | number | null;
type Said = { by?: string; text: string; kind?: string; at?: number; quiet?: number; origin?: string; turn?: string };
interface ReviewCard {
  /** The code of the answer, `ask.<code>` for a person's card and `at.<code>` for one that goes on. */
  is: string;
  over?: Record<string, Cell>;
  label?: string | null;
  says?: Said[];
  /** Rows of other tables: `[table, row]`. */
  rows?: Array<[string, Record<string, Cell>]>;
}

const SHA = "a".repeat(40);
const OLD = "b".repeat(40);
const start = Date.now() - 60 * 60_000;
/** Minutes into the last hour. */
const at = (min: number) => new Date(start + min * 60_000).toISOString();

const row = (name: string, cmd: string, ok = true) => ({ name, cmd, ok, code: ok ? 0 : 1, ms: 1, timedOut: false, tail: "" });
const UNIT = row("unit", "bun test");
const VERDICT = row("review", scheduledReviewCmd(SHA));
const OPTIONS = JSON.stringify({ class: "visual", options: [{ label: "Warm", recommended: true }, { label: "Cool" }] });
const checks = (...rows: unknown[]) => ({ checks_json: JSON.stringify(rows) });
const RED = { checks_state: "fail", ...checks(row("unit", "bun test", false)) };
const UNMEASURED = { checks_state: null, checks_commit: null, checks_json: null, checks_at: null };
const TO_JUDGE = checks(UNIT);

const ask = (question: string, ...options: string[]) => `\`\`\`question\n${question}\n${options.map((o) => `- ${o}`).join("\n")}\n\`\`\``;
const BACK = "Rimandata da sola all'agente: i check sono rossi"; // allow-italian: the note the bounces are counted by
const CAP = "aspetta: una persona — Questa card è già tornata in lavoro 3 volte"; // allow-italian: the line the bounce cap writes // allow-emdash: its separator
const log = (step: string, quote: string | null): [string, Record<string, Cell>] => ["card_step_log", { step, quote, actor: "system", at: at(20) }];

export const REVIEW_CARDS: Record<string, ReviewCard> = {
  // Nothing holds it back.
  queued: { is: "at.queued" },
  visible: { is: "ask.look", label: "visibile" },
  unlabelled: { is: "at.queued", label: null },

  // The checks.
  running: { is: "at.checks", over: { checks_state: "running" } },
  missing: { is: "ask.checks_missing", over: UNMEASURED },
  measured_soon: { is: "at.checks_queued", over: UNMEASURED },
  red: { is: "at.checks_red_back", over: RED },
  red_three_times: { is: "ask.checks_red", over: RED, says: [1, 2, 3].map((n) => ({ by: "system", text: `${BACK} (${n})`, at: 10 + n })) },
  red_of_another_commit: { is: "ask.checks_red", over: { ...RED, checks_commit: OLD } },
  stale: { is: "ask.checks_missing", over: { checks_commit: OLD } },

  // The independent review.
  to_judge: { is: "at.review", over: TO_JUDGE },
  judged_late: { is: "ask.no_reviewer", over: { ...TO_JUDGE, review_at: at(1), checks_at: at(2) } },
  reminded: { is: "at.review", over: { ...TO_JUDGE, review_at: at(1), checks_at: at(2), ai_review_reminded_at: at(50) } },
  review_mine: { is: "ask.review_yours", rows: [["card_step_owners", { step: "review", owner: "person" }]] },
  review_given: { is: "at.queued", rows: [["card_step_owners", { step: "review", owner: "person" }], ["card_review_oks", { commit_sha: SHA, at: at(55) }]] },
  work_asks: { is: "ask.approve", rows: [["card_step_owners", { step: "work", owner: "ai_ask" }]] },

  // Questions.
  question: { is: "ask.question", says: [{ text: ask("Keep the old name?", "yes", "no") }] },
  question_then_summary: { is: "ask.question", says: [{ text: ask("Which of the two?", "A", "B"), turn: "m1" }, { text: "The delivery in short", kind: "delivery", at: 52, turn: "m1" }] },
  question_of_an_older_turn: { is: "at.queued", says: [{ text: ask("Which of the two?", "A", "B") }, { text: "The delivery in short", kind: "delivery", at: 52 }] },
  question_answered: { is: "ask.you_wrote", says: [{ text: ask("Keep the old name?", "yes", "no") }, { by: "user", text: "yes", at: 53 }] },
  asked_at_work: { is: "ask.question", rows: [["open_questions", { topic_id: "t", question: "Warm or cool?", options_json: OPTIONS, created_at: at(40) }]] },
  answered_at_work: { is: "at.queued", rows: [["open_questions", { topic_id: "t", question: "Warm or cool?", options_json: OPTIONS, status: "answered", answer: "Cool", created_at: at(40) }]] },
  land_offer: { is: "at.queued", says: [{ text: ask("Ready.", "Landa su main") }] }, // allow-italian: the board's action label
  waits_line: { is: "ask.question", over: { description: "Brief.\naspetta: owner the key of the shop\nmore" } }, // allow-italian: the waits prefix is data
  waits_line_unnamed: { is: "at.queued", over: { description: "Brief.\naspetta: the key of the shop\nmore" } }, // allow-italian: the waits prefix is data
  ask_unclassed: { is: "at.queued", over: { human_ask: "May I rename it?" } },
  ask_unclassed_owned: { is: "ask.question", over: { human_ask: "Is the budget fine?" } },
  ask_money: { is: "ask.question", over: { human_ask: "May I spend 20 euros?", human_ask_class: "money" } },
  ask_visual: { is: "ask.question", over: { human_ask: "Does it look right?", human_ask_class: "visual" } },
  ask_technical: { is: "at.queued", over: { human_ask: "Which parser?", human_ask_class: "technical" } },
  ask_out_of_launches: { is: "ask.spent", over: { human_ask: "Tetto della card: 17 tentativi, $4.32 spesi.", human_ask_class: "decision" } }, // allow-italian: the server's note
  ask_system: { is: "ask.asks_to_look", over: { human_ask: "Look at it", human_ask_class: "system" } },

  // A person did something, or was left something.
  wrote: { is: "ask.you_wrote", says: [{ by: "user", text: "change the title" }] },
  wrote_quietly: { is: "at.queued", says: [{ by: "user", text: "note to self", quiet: 1 }] },
  wrote_to_live: { is: "at.agent_answering", over: { assigned_topic_id: "live0001-aaaa" }, says: [{ by: "user", text: "change the title" }] },
  held: { is: "ask.taken", rows: [["card_holds", { held_by: "user", quote: null, held_at: at(50) }]] },
  capped: { is: "ask.bounce_cap", over: { description: `Brief.\n${CAP}` } },
  look_left: { is: "ask.reserved", rows: [log("person_look", SHA)] },
  look_left_before: { is: "at.queued", rows: [log("person_look", OLD)] },
  reserved: { is: "ask.reserved", over: { ai_review_person_commit: SHA } },

  // Conflicts.
  conflict: { is: "at.conflict", rows: [log("conflict_waiting", SHA)] },
  conflict_mine: { is: "ask.conflict_stuck", rows: [log("conflict_waiting", SHA), ["card_step_owners", { step: "conflict", owner: "person" }]] },
  conflict_stuck: { is: "ask.conflict_stuck", rows: [log("conflict_exhausted", SHA)] },
  conflict_resolved: { is: "ask.conflict_resolved", rows: [log("conflict_by_ai", null), ["card_step_owners", { step: "conflict", owner: "ai_ask" }]] },

  // Somebody is on it, or nobody and it is broken.
  working: { is: "at.agent_working", over: { dispatch_state: "working" } },
  attempt_open: { is: "at.agent_working", rows: [["task_attempts", { idx: 1, topic_id: "live0001-bbbb", state: "running", created_at: at(5) }]] },
  attempt_dead: { is: "at.queued", rows: [["task_attempts", { idx: 1, topic_id: "dead0001-bbbb", state: "running", created_at: at(5) }]] },
  run_error: { is: "ask.run_error", over: { dispatch_error: "quota" } },
  open_step: { is: "ask.open_steps" },
  fallen: { is: "ask.land_failed" },

  // The land is decided already.
  approved: { is: "at.approved", over: { land_intent: "human" } },
  approved_ci: { is: "at.approved", over: { stage: "ci" } },
  approved_red: { is: "at.checks_red_back", over: { ...RED, land_intent: "human" } },
  intent_no: { is: "ask.approve", over: { auto_merge_intent: "no" } },
  intent_ask: { is: "ask.approve", over: { auto_merge_intent: "ai_ask" } },
  no_delivery: { is: "at.review", over: { delivery_branch: null, delivery_commit: null } },
  no_delivery_late: { is: "ask.approve", over: { delivery_branch: null, delivery_commit: null, review_at: at(1), checks_at: at(2) } },

  // Other boards.
  off: { is: "ask.approve", over: { project_id: "asks" } },
  off_intent_yes: { is: "ask.approve", over: { project_id: "asks", auto_merge_intent: "yes" } },
  off_intent_yes_ci: { is: "at.queued", over: { project_id: "asks", auto_merge_intent: "yes", ...checks(row("ci", "github-ci:1"), VERDICT) } },
  no_bar: { is: "ask.approve", over: { project_id: "bare" } },
  red_main: { is: "at.main_red", over: { project_id: "broken" } },
  red_main_repair: { is: "at.queued", over: { project_id: "broken", claude_task_id: "main-ci-red:broken" } },
  red_main_approved: { is: "at.main_red", over: { project_id: "broken", land_intent: "human" } },
  red_main_fallen: { is: "at.main_red", over: { project_id: "broken" } },
  sight_taken: { is: "at.queued", over: { project_id: "delegates" }, label: "visibile" },
  sight_open: { is: "ask.look", over: { project_id: "delegates" }, label: "visibile" },
  person_approves: { is: "ask.approve", over: { project_id: "guarded" } },
  person_approves_to_judge: { is: "at.review", over: { project_id: "guarded", ...TO_JUDGE } },
  reconciled_late: { is: "at.review", over: { project_id: "reconciled", ...TO_JUDGE, review_at: at(1), checks_at: at(2) } },
  reconciled_red: { is: "at.checks_red_back", over: { project_id: "reconciled", ...RED }, says: [1, 2, 3].map((n) => ({ by: "system", text: `${BACK} (${n})`, at: 10 + n })) },
  covered_red: { is: "at.checks_red_back", over: { project_id: "covered", ...RED }, says: [1, 2, 3].map((n) => ({ by: "system", text: `${BACK} (${n})`, at: 10 + n })) },
};

export const REVIEW_ANSWERS: Answers = {
  realReview: true, reviewMinutes: 15, ownerNames: ["owner"],
  liveSessions: ["topic:live0001"], queuedChecks: ["measured_soon"], fallenLands: ["fallen", "red_main_fallen"], redMains: ["broken"], sights: ["sight_taken"],
};

let clean: Uint8Array | null = null;

/** A database of the real migrations: the reduced one of the other cases has no tables of the steps. */
function migrated(): Database {
  if (!clean) {
    const db = new Database(":memory:");
    const log = console.log;
    console.log = () => undefined;
    try { runMigrations(db, join(import.meta.dir, "../../..")); } finally { console.log = log; }
    clean = db.serialize();
    db.close();
  }
  const db = Database.deserialize(clean);
  db.run("PRAGMA foreign_keys = OFF");
  return db;
}

export function reviewDb(): Database {
  const db = migrated();
  const bar = JSON.stringify([{ name: "unit", cmd: "bun test" }]);
  for (const [project_id, merges, review_checks, delegate_sight_ok] of [
    ["merges", 1, bar, 0], ["asks", 0, bar, 0], ["bare", 1, null, 0], ["broken", 1, bar, 0], ["delegates", 1, bar, 1],
    ["guarded", 1, bar, 0], ["reconciled", 1, bar, 0], ["covered", 1, bar, 0],
  ] as const) insert(db, "board_settings", { project_id, dispatch_auto_merge: merges, review_checks, delegate_sight_ok });
  insert(db, "board_step_owners", { project_id: "guarded", step: "approval", owner: "person", updated_at: at(0) });
  insert(db, "reconciler_boards", { project_id: "reconciled", mode: "on", updated_at: 0 });
  insert(db, "board_workflow_rules", { scope: "covered", reviewer_covers: '["technical"]', updated_at: at(0) });

  let said = 0;
  for (const [id, c] of Object.entries(REVIEW_CARDS)) {
    insert(db, "tasks", {
      id, project_id: "merges", text: id, status: "review", created_at: at(0), updated_at: at(0), review_at: at(50),
      delivery_branch: "topics/x", delivery_commit: SHA, checks_state: "pass", checks_commit: SHA, checks_at: at(51),
      ...checks(UNIT, VERDICT), ...c.over,
    });
    const label = c.label === undefined ? "invisibile" : c.label; // allow-italian: the stored label
    if (label) insert(db, "task_labels", { task_id: id, label, source: "agent", created_at: at(0) });
    for (const s of c.says ?? []) {
      insert(db, "task_comments", {
        id: `c${said++}`, task_id: id, author: s.by ?? "agent:1234", content: s.text, kind: s.kind ?? "comment",
        created_at: at(s.at ?? 51), quiet: s.quiet ?? 0, origin: s.origin ?? null, message_id: s.turn ?? null,
      });
    }
    for (const [table, r] of c.rows ?? []) {
      insert(db, table, ["task_attempts", "open_questions"].includes(table) ? { id: `at-${id}`, task_id: id, ...r } : { card_id: id, ...r });
    }
  }
  insert(db, "tasks", { id: "step", project_id: "merges", text: "step", status: "todo", parent_task_id: "open_step", created_at: at(0), updated_at: at(0) });
  return db;
}
