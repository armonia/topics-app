/**
 * HOW MANY CARDS REACH `done` ON THEIR OWN (KANBAN-AUTONOMY-01): a read-only look
 * at the board's database that says, for every card the dispatcher sent off and
 * that closed in a window, who acted at each status change and what kind of
 * step somebody outside the engine had to take.
 *
 * THE RULE, one signature at a time:
 *  - `person` (a person's SIGNATURE): `user` written from the interface
 *    (`origin = 'interface'`), a `guest:` collaborator, or a chat turn that
 *    carries a person id AND the send key a client attaches. The person id alone
 *    proves nothing: a call from this machine with no paired device is signed as
 *    the owner, scripts and agents included. A turn saved with the mark of an
 *    agent's message is `chat`; one without the mark that opens with a prefix
 *    listed in the `relayedTurnOpenings` setting is `unattributed`.
 *  - `chat` (a chat or an agent): `agent:<id>` of a session known here that is
 *    not the card's own.
 *  - `engine`: `system`, `dispatcher`, `verifier`, the card's own sessions, and
 *    a bare `agent` on a delivery (a node delivers that way).
 *  - `unattributed`: everything else. `user` through the API (scripts and the
 *    automatic review sign like that), `agent:unknown`, a merge nobody signed.
 * A card counts once: with a person, else unattributed, else with a chat or
 * agent, else on its own. «No person» is the last two together, so a missing
 * signature never counts there.
 */
import type { Database } from "bun:sqlite";
import { AGENT_AUTHOR, agentAuthor, UNIDENTIFIED_AGENT_ID, UNKNOWN_AGENT_ID, canonicalAgentAuthor } from "../../shared/comment-author";
import { parseStatusEvent } from "../../shared/board-base";
import { MACHINE_ROW_SQL } from "../../shared/prompt-number";

export type Actor = "person" | "chat" | "engine" | "unattributed";

export const INTERVENTION_CLASSES = [
  "sent_back", "approval", "requeue", "merge_retry", "conflict", "manual_close", "message",
] as const;
export type InterventionClass = (typeof INTERVENTION_CLASSES)[number];

export type CardAutonomyOutcome = "alone" | "chat" | "person" | "unattributed";

export interface Transition { at: string; from: string; to: string; actor: Actor; reason: string | null }
export interface Intervention { at: string; cls: InterventionClass; actor: Actor }

export interface CardReport {
  id: string;
  projectId: string;
  title: string;
  completedAt: string;
  outcome: CardAutonomyOutcome;
  /** For a card nobody outside the engine touched: whether the clock review looked at it. */
  clockReview: boolean;
  transitions: Transition[];
  interventions: Intervention[];
}

export interface Tally { total: number; noPerson: number; alone: number; aloneNoReview: number; aloneClockReview: number; chat: number; person: number; unattributed: number }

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
/** How much of a turn is read to compare its opening; a longer configured prefix is cut. */
const OPENING_CHARS = 200;
const PREFIX_CHARS = 100;

export interface AutonomyQuery {
  /** ISO instant, included. */
  from: string;
  /** ISO instant, excluded. */
  to: string;
  projectId?: string;
}

interface TaskRow {
  id: string; project_id: string; text: string; completed_at: string; parent_task_id: string | null;
  assigned_topic_id: string | null; done_actor: string | null; dispatch_attempts: number | null; land_intent: string | null;
}
interface CommentRow { author: string | null; kind: string | null; content: string; created_at: string; origin: string | null }

function tableExists(db: Database, name: string): boolean {
  return !!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

/** Who signed a row, seen from a card whose own sessions are `own`. `origin` is the surface the write came from. */
export function actorOf(
  author: string | null | undefined, origin: string | null | undefined,
  own: ReadonlySet<string>, knownTopics: ReadonlySet<string>,
): Actor {
  const a = (author ?? "").trim();
  // `user` is also what a script gets through the API: only the interface's mark proves a person.
  if (a === "user") return origin === "interface" ? "person" : "unattributed";
  if (a.startsWith("guest:")) return "person";
  if (a === "system" || a === "dispatcher" || a === "verifier") return "engine";
  const agent = canonicalAgentAuthor(a);
  if (!agent) return "unattributed"; // bare `agent`, free text, nothing
  if (agent === agentAuthor(UNKNOWN_AGENT_ID) || agent === agentAuthor(UNIDENTIFIED_AGENT_ID)) return "unattributed";
  const id = agent.slice(agent.indexOf(":") + 1);
  if (own.has(id)) return "engine";
  if (id === "coordinator" || id === "session" || knownTopics.has(id)) return "chat";
  return "unattributed"; // an id this database cannot place, e.g. a session on another machine
}

/** A node delivers signing a bare `agent`: on a delivery that is the card's own agent, so the engine. */
function isBareAgentDelivery(c: CommentRow, ev: { from: string; to: string } | null): boolean {
  if ((c.author ?? "").trim() !== AGENT_AUTHOR) return false;
  return c.kind === "delivery" || (ev?.from === "in_progress" && ev.to === "review");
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

interface ChatTurnRow { at: string; person: string | null; sendKey: string | null; opening: string | null; mark: string }

const straightQuotes = (s: string) => s.replaceAll("’", "'");

/** The `relayedTurnOpenings` setting as a list: one prefix per line. Empty by default. */
export function parseRelayedTurnOpenings(raw: string | null | undefined): string[] {
  return (raw ?? "").split("\n").map((l) => l.trim().slice(0, PREFIX_CHARS)).filter(Boolean);
}

/** Whether `text` opens with `prefix` as whole words: the prefix may not stop in the middle of one. */
function opensWith(text: string, prefix: string): boolean {
  const t = straightQuotes(text);
  const p = straightQuotes(prefix);
  if (!t.startsWith(p)) return false;
  return !/[\p{L}\p{N}]$/u.test(p) || !/^[\p{L}\p{N}]/u.test(t.slice(p.length));
}

/** Read from the database being counted, so the script and the worker follow the setting too. */
function relayedOpenings(db: Database): string[] {
  if (!db.query("SELECT 1 FROM pragma_table_info('app_settings') WHERE name = 'relayed_turn_openings'").get()) return [];
  const row = db.query("SELECT relayed_turn_openings AS v FROM app_settings WHERE id = 1").get() as { v: string | null } | null;
  return parseRelayedTurnOpenings(row?.v);
}

/** Automations post on a person's behalf: without the agent mark, only the installation can name their openings. */
function chatTurnActor(r: ChatTurnRow, relayed: readonly string[]): Actor {
  if (r.mark === "chat") return "chat";
  const opening = (r.opening ?? "").trimStart();
  if (!r.person || !r.sendKey || relayed.some((p) => opensWith(opening, p))) return "unattributed";
  return "person";
}

/** Person and chat turns typed into the card's own sessions while it was open. */
function sessionInterventions(db: Database, own: ReadonlySet<string>, since: string, until: string, relayed: readonly string[]): Intervention[] {
  const out: Intervention[] = [];
  for (const topicId of own) {
    const rows = db.query(
      `SELECT m.timestamp AS at, m.author_person_id AS person, m.client_message_id AS sendKey, substr(m.content, 1, ${OPENING_CHARS}) AS opening,
         CASE WHEN ${MACHINE_ROW_SQL.replaceAll("blocks", "m.blocks")} THEN 'machine'
              WHEN typeof(m.blocks) = 'text' AND m.blocks LIKE '%"kind":"agent-message"%' THEN 'chat'
              ELSE 'plain' END AS mark
       FROM messages m JOIN topics t ON t.session_key = m.session_key
       WHERE t.id = ? AND m.role = 'user' AND m.timestamp > ? AND m.timestamp <= ?`,
    ).all(topicId, since, until) as ChatTurnRow[];
    for (const r of rows) {
      if (r.mark === "machine") continue;
      out.push({ at: r.at, cls: "message", actor: chatTurnActor(r, relayed) });
    }
  }
  return out;
}

function analyzeCard(
  db: Database, task: TaskRow, comments: readonly CommentRow[], departedAt: string | null,
  knownTopics: ReadonlySet<string>, has: { attempts: boolean; approvals: boolean; messages: boolean; relayed: readonly string[] },
): CardReport {
  const own = ownTopics(db, task, comments, has.attempts);
  const since = departedAt ?? "";
  const transitions: Transition[] = [];
  const interventions: Intervention[] = [];
  const add = (at: string, cls: InterventionClass, actor: Actor) => interventions.push({ at, cls, actor });
  let clockReview = false;
  let autoLanded = false;
  let merged: string | null = null;
  let landFailed = false;
  /** A land queued again after a failed one; `auto` once the auto-land's note shows it was the engine's. */
  let retry: { at: string; auto: boolean } | null = null;
  let personLeftReview = false;
  const closeRetry = () => {
    if (retry) add(retry.at, "merge_retry", retry.auto ? "engine" : "unattributed");
    retry = null;
  };

  for (const c of comments) {
    if (c.kind === "status") {
      const ev = parseStatusEvent(c.content);
      if (!ev) continue;
      const actor = isBareAgentDelivery(c, ev) ? "engine" : actorOf(c.author, c.origin, own, knownTopics);
      transitions.push({ at: c.created_at, from: ev.from, to: ev.to, actor, reason: ev.reason });
      if (ev.reason && CLOCK_REVIEW.test(ev.reason)) clockReview = true;
      if (ev.reason && LANDED_REASON.test(ev.reason)) merged ??= c.created_at;
      if (c.author === "user" && ev.from === "review") personLeftReview = true;
      if (c.created_at <= since) continue;
      if (ev.reason && CONFLICT.test(ev.reason)) add(c.created_at, "conflict", actor);
      if (actor !== "engine") add(c.created_at, classOfTransition(ev.from, ev.to), actor);
      continue;
    }
    if (isBareAgentDelivery(c, null)) continue;
    const actor = actorOf(c.author, c.origin, own, knownTopics);
    if (actor !== "engine") {
      if (c.created_at > since) add(c.created_at, "message", actor);
      continue;
    }
    // The card's own agent may quote any of these words: only the board's notes are facts.
    if (canonicalAgentAuthor(c.author)) continue;
    if (CLOCK_REVIEW.test(c.content)) clockReview = true;
    if (c.content.startsWith(AUTO_LAND_NOTE)) {
      autoLanded = true;
      if (retry) retry.auto = true;
    }
    if (c.content.startsWith(MERGED_NOTE)) merged ??= c.created_at;
    if (c.content.includes(LAND_FAILED)) {
      closeRetry();
      landFailed = true;
    } else if (c.content.startsWith(LAND_QUEUED_NOTE) && landFailed) {
      // Every land writes this note when queued: only one after a failure is a merge run again.
      closeRetry();
      landFailed = false;
      if (c.created_at > since) retry = { at: c.created_at, auto: false };
    }
    if (c.created_at > since && CONFLICT.test(c.content)) add(c.created_at, "conflict", "engine");
  }
  closeRetry();

  if (has.approvals) {
    const rows = db.query(
      "SELECT status, reviewed_by, reviewed_at AS at FROM approvals WHERE task_id = ? AND status IN ('approved','rejected') AND reviewed_by IS NOT NULL",
    ).all(task.id) as { status: string; reviewed_by: string; at: string | null }[];
    for (const r of rows) {
      // An approval row has no origin: a `user` one is read from the status row it wrote, when there is one.
      if (r.reviewed_by === "user" && personLeftReview) continue;
      const actor = actorOf(r.reviewed_by, null, own, knownTopics);
      const cls: InterventionClass = r.status === "approved" ? "approval" : "sent_back";
      // An unsigned verdict already read from its status row is the same step, not a second one.
      if (actor === "unattributed" && interventions.some((i) => i.cls === cls && i.actor === actor)) continue;
      if (actor !== "engine") add(r.at ?? task.completed_at, cls, actor);
    }
  }
  if (has.messages) interventions.push(...sessionInterventions(db, own, since, task.completed_at, has.relayed));

  // A close already listed, signed or not, is not listed a second time.
  if (!interventions.some((i) => i.cls === "approval" || i.cls === "manual_close")) {
    // `done_actor = 'human'` is the permission a caller had, API scripts included: it names no person.
    if (task.done_actor === "human") add(task.completed_at, "approval", "unattributed");
    // The code reached main and nothing says who asked: not the auto-land, not the clock review, not
    // `land_intent = 'auto'` (the CI phase lands without the auto-land's note and leaves only this).
    else if (merged && !autoLanded && !clockReview && task.land_intent !== "auto") add(merged, "approval", "unattributed");
  }
  // With no history at all there is nothing to prove the card ran alone.
  if (!transitions.length) add(task.completed_at, "manual_close", "unattributed");

  const actors = new Set(interventions.map((i) => i.actor));
  const outcome: CardAutonomyOutcome = actors.has("person") ? "person" : actors.has("unattributed") ? "unattributed"
    : actors.has("chat") ? "chat" : "alone";
  return {
    id: task.id, projectId: task.project_id, title: task.text, completedAt: task.completed_at,
    outcome, clockReview, transitions, interventions,
  };
}

function tally(cards: readonly CardReport[]): Tally {
  const of = (outcome: CardAutonomyOutcome) => cards.filter((c) => c.outcome === outcome);
  const alone = of("alone");
  return {
    total: cards.length,
    noPerson: alone.length + of("chat").length,
    alone: alone.length,
    aloneNoReview: alone.filter((c) => !c.clockReview).length,
    aloneClockReview: alone.filter((c) => c.clockReview).length,
    chat: of("chat").length,
    person: of("person").length,
    unattributed: of("unattributed").length,
  };
}

export function cardAutonomy(db: Database, q: AutonomyQuery): AutonomyReport {
  const has = {
    attempts: tableExists(db, "task_attempts"),
    approvals: tableExists(db, "approvals"),
    messages: tableExists(db, "messages") && tableExists(db, "topics"),
    relayed: relayedOpenings(db),
  };
  const knownTopics = new Set(
    tableExists(db, "topics") ? (db.query("SELECT id FROM topics").all() as { id: string }[]).map((r) => r.id) : [],
  );
  const rows = db.query(
    `SELECT id, project_id, text, completed_at, parent_task_id, assigned_topic_id, done_actor, dispatch_attempts, land_intent
     FROM tasks WHERE status = 'done' AND completed_at >= ?1 AND completed_at < ?2 AND (?3 IS NULL OR project_id = ?3)
     ORDER BY completed_at`,
  ).all(q.from, q.to, q.projectId ?? null) as TaskRow[];
  const commentsOf = db.query("SELECT author, kind, content, created_at, origin FROM task_comments WHERE task_id = ? ORDER BY created_at, rowid");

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
