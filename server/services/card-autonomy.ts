/**
 * HOW MANY CARDS REACH `done` ON THEIR OWN (KANBAN-RECON-09): a read-only look
 * at the board's database that says, for every card the dispatcher sent off and
 * that closed in a window, who acted at each status change and what kind of
 * step somebody outside the engine had to take.
 *
 * Actors: a `person`, a `chat` (an agent session that is not the card's own),
 * the `engine` (the board itself and the card's own agent), or `unattributed`
 * when the row carries no usable signature. A missing signature never counts
 * as the card running on its own.
 */
import type { Database } from "bun:sqlite";
import { agentAuthor, UNIDENTIFIED_AGENT_ID, UNKNOWN_AGENT_ID, canonicalAgentAuthor } from "../../shared/comment-author";
import { parseStatusEvent } from "../../shared/board-base";
import { MACHINE_ROW_SQL } from "../../shared/prompt-number";

export type Actor = "person" | "chat" | "engine" | "unattributed";

export const INTERVENTION_CLASSES = [
  "sent_back", "approval", "requeue", "merge_retry", "conflict", "manual_close", "message",
] as const;
export type InterventionClass = (typeof INTERVENTION_CLASSES)[number];

export type Outcome = "alone" | "unattributed" | "touched";

export interface Transition { at: string; from: string; to: string; actor: Actor; reason: string | null }
export interface Intervention { at: string; cls: InterventionClass; actor: Actor }

export interface CardReport {
  id: string;
  projectId: string;
  title: string;
  completedAt: string;
  outcome: Outcome;
  /** For a card nobody outside the engine touched: whether the clock review looked at it. */
  clockReview: boolean;
  transitions: Transition[];
  interventions: Intervention[];
}

export interface Tally { total: number; alone: number; aloneNoReview: number; aloneClockReview: number; unattributed: number; touched: number }

export interface AutonomyReport {
  from: string;
  to: string;
  /** Why the counted set is smaller than "closed in the window". */
  funnel: { closed: number; subtasks: number; neverDispatched: number; counted: number };
  totals: Tally;
  boards: Array<{ projectId: string } & Tally>;
  /** Cards per intervention class, split by who acted (a card counts once per cell). */
  classes: Record<InterventionClass, Record<Actor, number>>;
  cards: CardReport[];
}

/** Openings of the notes the board writes. They are stored text, so they are matched as written. */
const AUTO_LAND_NOTE = "Atterrata da sola";
const MERGED_NOTE = "Mergiato su main";
const LAND_QUEUED_NOTE = "Land accodato";
const LAND_FAILED = "Land NON riuscito";
const CLOCK_REVIEW = /ripasso a orario|revisione a orario/i;
const CONFLICT = /conflitto/i;
const LANDED_REASON = /^landed:/;

export interface AutonomyQuery {
  /** ISO instant, included. */
  from: string;
  /** ISO instant, excluded. */
  to: string;
  projectId?: string;
}

interface TaskRow {
  id: string; project_id: string; text: string; completed_at: string; parent_task_id: string | null;
  assigned_topic_id: string | null; done_actor: string | null; dispatch_attempts: number | null;
}
interface CommentRow { author: string | null; kind: string | null; content: string; created_at: string }

function tableExists(db: Database, name: string): boolean {
  return !!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

/** Who signed a row, seen from a card whose own sessions are `own`. */
export function actorOf(author: string | null | undefined, own: ReadonlySet<string>, knownTopics: ReadonlySet<string>): Actor {
  const a = (author ?? "").trim();
  if (a === "user" || a.startsWith("guest:")) return "person";
  if (a === "system" || a === "dispatcher" || a === "verifier") return "engine";
  const agent = canonicalAgentAuthor(a);
  if (!agent) return "unattributed"; // bare `agent`, free text, nothing
  if (agent === agentAuthor(UNKNOWN_AGENT_ID) || agent === agentAuthor(UNIDENTIFIED_AGENT_ID)) return "unattributed";
  const id = agent.slice(agent.indexOf(":") + 1);
  if (own.has(id)) return "engine";
  if (id === "coordinator" || id === "session" || knownTopics.has(id)) return "chat";
  return "unattributed"; // an id this database cannot place, e.g. a session on another machine
}

function classOfTransition(from: string, to: string): InterventionClass {
  if (to === "done") return from === "review" ? "approval" : "manual_close";
  if (from === "review") return "sent_back";
  if (to === "todo" || to === "in_progress") return "requeue";
  return "message";
}

function ownTopics(db: Database, task: TaskRow, comments: readonly CommentRow[], hasAttempts: boolean): Set<string> {
  const own = new Set<string>();
  if (task.assigned_topic_id) own.add(task.assigned_topic_id);
  if (hasAttempts) {
    const rows = db.query("SELECT topic_id FROM task_attempts WHERE task_id = ? AND topic_id IS NOT NULL").all(task.id) as { topic_id: string }[];
    for (const r of rows) own.add(r.topic_id);
  }
  // Only the card's own agent delivers it: earlier sessions are found here.
  for (const c of comments) {
    const agent = c.kind === "delivery" ? canonicalAgentAuthor(c.author) : null;
    if (agent) own.add(agent.slice(agent.indexOf(":") + 1));
  }
  return own;
}

/** Person and chat turns typed into the card's own sessions while it was open. */
function sessionInterventions(db: Database, own: ReadonlySet<string>, since: string, until: string): Intervention[] {
  const out: Intervention[] = [];
  for (const topicId of own) {
    const rows = db.query(
      `SELECT m.timestamp AS at, m.author_person_id AS person,
         CASE WHEN ${MACHINE_ROW_SQL.replaceAll("blocks", "m.blocks")} THEN 'machine'
              WHEN typeof(m.blocks) = 'text' AND m.blocks LIKE '%"kind":"agent-message"%' THEN 'chat'
              ELSE 'plain' END AS mark
       FROM messages m JOIN topics t ON t.session_key = m.session_key
       WHERE t.id = ? AND m.role = 'user' AND m.timestamp > ? AND m.timestamp <= ?`,
    ).all(topicId, since, until) as { at: string; person: string | null; mark: string }[];
    for (const r of rows) {
      if (r.mark === "machine") continue;
      out.push({ at: r.at, cls: "message", actor: r.mark === "chat" ? "chat" : r.person ? "person" : "unattributed" });
    }
  }
  return out;
}

function analyzeCard(
  db: Database, task: TaskRow, comments: readonly CommentRow[], departedAt: string | null,
  knownTopics: ReadonlySet<string>, has: { attempts: boolean; approvals: boolean; messages: boolean },
): CardReport {
  const own = ownTopics(db, task, comments, has.attempts);
  const since = departedAt ?? "";
  const transitions: Transition[] = [];
  const interventions: Intervention[] = [];
  const add = (at: string, cls: InterventionClass, actor: Actor) => interventions.push({ at, cls, actor });
  let clockReview = false;
  let autoLanded = false;
  let merged: string | null = null;
  let landRequests = 0;

  for (const c of comments) {
    if (c.kind === "status") {
      const ev = parseStatusEvent(c.content);
      if (!ev) continue;
      const actor = actorOf(c.author, own, knownTopics);
      transitions.push({ at: c.created_at, from: ev.from, to: ev.to, actor, reason: ev.reason });
      if (ev.reason && CLOCK_REVIEW.test(ev.reason)) clockReview = true;
      if (ev.reason && LANDED_REASON.test(ev.reason)) merged ??= c.created_at;
      if (c.created_at <= since) continue;
      if (ev.reason && CONFLICT.test(ev.reason)) add(c.created_at, "conflict", actor);
      if (actor !== "engine") add(c.created_at, classOfTransition(ev.from, ev.to), actor);
      continue;
    }
    const actor = actorOf(c.author, own, knownTopics);
    if (actor !== "engine") {
      if (c.created_at > since) add(c.created_at, "message", actor);
      continue;
    }
    // The card's own agent may quote any of these words: only the board's notes are facts.
    if (canonicalAgentAuthor(c.author)) continue;
    if (CLOCK_REVIEW.test(c.content)) clockReview = true;
    if (c.content.startsWith(AUTO_LAND_NOTE)) autoLanded = true;
    if (c.content.startsWith(MERGED_NOTE)) merged ??= c.created_at;
    if (c.content.startsWith(LAND_QUEUED_NOTE) || c.content.includes(LAND_FAILED)) landRequests++;
    if (c.created_at > since && CONFLICT.test(c.content)) add(c.created_at, "conflict", "engine");
  }

  if (has.approvals) {
    const rows = db.query(
      "SELECT status, reviewed_by, reviewed_at AS at FROM approvals WHERE task_id = ? AND status IN ('approved','rejected') AND reviewed_by IS NOT NULL",
    ).all(task.id) as { status: string; reviewed_by: string; at: string | null }[];
    for (const r of rows) {
      const actor = actorOf(r.reviewed_by, own, knownTopics);
      if (actor !== "engine") add(r.at ?? task.completed_at, r.status === "approved" ? "approval" : "sent_back", actor);
    }
  }
  if (has.messages) interventions.push(...sessionInterventions(db, own, since, task.completed_at));

  // A second land request is a merge run again. Its own note is unsigned: only the auto-land's note names who asked.
  if (landRequests > 1) add(merged ?? task.completed_at, "merge_retry", autoLanded ? "engine" : "unattributed");

  const signedClose = interventions.some((i) => (i.cls === "approval" || i.cls === "manual_close") && (i.actor === "person" || i.actor === "chat"));
  if (!signedClose) {
    if (task.done_actor === "human") add(task.completed_at, "approval", "person");
    // The code reached main and no row says who asked: not the auto-land, not the clock review.
    else if (merged && !autoLanded && !clockReview) add(merged, "approval", "unattributed");
  }
  // With no history at all there is nothing to prove the card ran alone.
  if (!transitions.length) add(task.completed_at, "manual_close", "unattributed");

  const outcome: Outcome = interventions.some((i) => i.actor === "person" || i.actor === "chat") ? "touched"
    : interventions.some((i) => i.actor === "unattributed") ? "unattributed" : "alone";
  return {
    id: task.id, projectId: task.project_id, title: task.text, completedAt: task.completed_at,
    outcome, clockReview, transitions, interventions,
  };
}

function tally(cards: readonly CardReport[]): Tally {
  const alone = cards.filter((c) => c.outcome === "alone");
  return {
    total: cards.length,
    alone: alone.length,
    aloneNoReview: alone.filter((c) => !c.clockReview).length,
    aloneClockReview: alone.filter((c) => c.clockReview).length,
    unattributed: cards.filter((c) => c.outcome === "unattributed").length,
    touched: cards.filter((c) => c.outcome === "touched").length,
  };
}

export function cardAutonomy(db: Database, q: AutonomyQuery): AutonomyReport {
  const has = {
    attempts: tableExists(db, "task_attempts"),
    approvals: tableExists(db, "approvals"),
    messages: tableExists(db, "messages") && tableExists(db, "topics"),
  };
  const knownTopics = new Set(
    tableExists(db, "topics") ? (db.query("SELECT id FROM topics").all() as { id: string }[]).map((r) => r.id) : [],
  );
  const rows = db.query(
    `SELECT id, project_id, text, completed_at, parent_task_id, assigned_topic_id, done_actor, dispatch_attempts
     FROM tasks WHERE status = 'done' AND completed_at >= ?1 AND completed_at < ?2 AND (?3 IS NULL OR project_id = ?3)
     ORDER BY completed_at`,
  ).all(q.from, q.to, q.projectId ?? null) as TaskRow[];
  const commentsOf = db.query("SELECT author, kind, content, created_at FROM task_comments WHERE task_id = ? ORDER BY created_at, rowid");

  const cards: CardReport[] = [];
  let subtasks = 0;
  let neverDispatched = 0;
  for (const task of rows) {
    if (task.parent_task_id) { subtasks++; continue; }
    const comments = commentsOf.all(task.id) as CommentRow[];
    // Departure = the first time the dispatcher moved it to work.
    const departed = comments.find((c) => c.kind === "status" && c.author === "dispatcher" && c.content.startsWith("todo→in_progress"));
    if (!departed && !(task.dispatch_attempts ?? 0)) { neverDispatched++; continue; }
    cards.push(analyzeCard(db, task, comments, departed?.created_at ?? null, knownTopics, has));
  }

  const classes = Object.fromEntries(INTERVENTION_CLASSES.map((cls) => [cls, { person: 0, chat: 0, engine: 0, unattributed: 0 }])) as AutonomyReport["classes"];
  for (const card of cards) {
    for (const key of new Set(card.interventions.map((i) => `${i.cls}|${i.actor}`))) {
      const [cls, actor] = key.split("|") as [InterventionClass, Actor];
      classes[cls][actor]++;
    }
  }
  const boards = [...new Set(cards.map((c) => c.projectId))].sort()
    .map((projectId) => ({ projectId, ...tally(cards.filter((c) => c.projectId === projectId)) }));

  return {
    from: q.from,
    to: q.to,
    funnel: { closed: rows.length, subtasks, neverDispatched, counted: cards.length },
    totals: tally(cards),
    boards,
    classes,
    cards,
  };
}
