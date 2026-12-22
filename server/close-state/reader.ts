/**
 * THE FACTS A CLOSE VERDICT IS MADE OF, read from the tables (CHAT-CLOSE-02).
 *
 * The one place that knows where they live. Every read is for all open chats at
 * once, except the tail of a chat (its last words), which the service keeps and
 * asks again only for a chat that moved: that is what keeps a full pass cheap.
 */
import type { Database } from "bun:sqlite";
import { cardWaitKey, prWaitKey, type CloseDeclaration, type CloseWait, type PendingFact } from "../../shared/close-state";
import { readClosePhrase, type ClosePhraseReading } from "../../shared/close-phrase";
import { MACHINE_ROW_SQL } from "../../shared/prompt-number";
import type { AttentionTaskMap } from "../../shared/attention";

export interface OpenTopic {
  id: string;
  name: string;
  sessionKey: string;
  /** The place of its last row: a tail read before it is stale, whatever frame was missed. */
  lastOrder: number | null;
  /** Made by the board (`task`, `attempt`) or as a sub-agent: whoever made it closes it, so it never takes over a wait. */
  madeBy: string | null;
  provider: string | null;
}

/** The end of a conversation, as far as the verdict needs it. */
export interface ChatTail {
  /** No message at all: a chat nobody used has nothing to close. */
  empty: boolean;
  /** A row is still being written: this reading is good for one pass only. */
  unsettled: boolean;
  phrase: ClosePhraseReading;
  /** The last row of the chat is the assistant message `phrase` was read from. */
  phraseIsLast: boolean;
  /** The person's last message came after every assistant word. */
  unanswered: boolean;
  /** When the last row was written: which of two chats is the livelier one. */
  lastAt: string;
  lastOrder: number | null;
}

export interface CardRow {
  id: string;
  text: string;
  status: string;
  archived: number;
  opener: string | null;
  parent: string | null;
  topicId: string | null;
  assignedTopicId: string | null;
}

/** Most chats end with their answer: three rows find it, and a longer walk doubles its page. */
const TAIL_PAGE = 3;

/** Reading `blocks` is what costs (up to hundreds of KB a row), so the mark is asked only for the rows that decide. */
function isMachineRow(db: Database, rowid: number): boolean {
  return (db.query(`SELECT ${MACHINE_ROW_SQL} AS machine FROM messages WHERE rowid = ?`).get(rowid) as { machine: number | null } | null)?.machine === 1;
}

/** Walks a chat back from its end until its last assistant words. */
export function readTail(db: Database, sessionKey: string, phrases: readonly string[]): ChatTail {
  const tail: ChatTail = { empty: true, unsettled: false, phrase: readClosePhrase(""), phraseIsLast: false, unanswered: false, lastAt: "", lastOrder: null };
  let row = 0;
  for (let size = TAIL_PAGE; ; size *= 2) {
    const page = db.query(
      `SELECT rowid, role, content, timestamp AS at, sort_order AS position, COALESCE(partial, 0) AS partial
         FROM messages WHERE session_key = ? ORDER BY sort_order DESC, timestamp IS NULL DESC, timestamp DESC, rowid DESC LIMIT ? OFFSET ?`,
    ).all(sessionKey, size, row) as Array<{ rowid: number; role: string; content: string | null; at: string | null; position: number; partial: number }>;
    for (const m of page) {
      if (tail.empty) { tail.empty = false; tail.lastAt = m.at ?? ""; tail.lastOrder = m.position; }
      if (m.partial) tail.unsettled = true;
      if (m.role === "user" && !tail.unanswered) tail.unanswered = !isMachineRow(db, m.rowid);
      if (m.role === "assistant" && !m.partial && m.content?.trim() && !isMachineRow(db, m.rowid)) {
        return { ...tail, phrase: readClosePhrase(m.content, phrases), phraseIsLast: row === 0 };
      }
      row++;
    }
    if (page.length < size) return tail;
  }
}

/** How far back a stretch of conversation is walked: a hook chains three turns at most. */
const STRETCH_ROWS = 40;

export type FollowUp = "done" | "running" | "failed" | "missing";

/**
 * How the turn that a `turn-end` hook asked for went, once the chat said it can
 * be closed (`services/hook-continuation.ts`). The trace is in the rows: a user
 * row marked `hook-nudge`, and the `end_reason` of what answered it. Counted only
 * after the closing statement and since the person last wrote; the last answer
 * decides, so a turn cut by a restart and resumed counts as its resumption.
 */
export function readFollowUp(db: Database, sessionKey: string, declaredAt: string | null, phrases: readonly string[]): FollowUp {
  const rows = db.query(
    `SELECT rowid, role, content, timestamp AS at, end_reason AS ended, COALESCE(partial, 0) AS partial,
            CASE WHEN role = 'user' THEN typeof(blocks) = 'text' AND blocks LIKE '%"kind":"hook-nudge"%' ELSE 0 END AS nudge
       FROM messages WHERE session_key = ? ORDER BY sort_order DESC, timestamp IS NULL DESC, timestamp DESC, rowid DESC LIMIT ${STRETCH_ROWS}`,
  ).all(sessionKey) as Array<{ rowid: number; role: string; content: string | null; at: string | null; ended: string | null; partial: number; nudge: number }>;
  const start = rows.findIndex((r) => r.role === "user" && !r.nudge && !isMachineRow(db, r.rowid));
  let said = false;
  let state: FollowUp = "missing";
  for (const r of (start < 0 ? rows : rows.slice(0, start)).reverse()) {
    if (declaredAt !== null && (r.at ?? "") > declaredAt) said = true;
    if (r.nudge && said) state = "running";
    else if (r.role === "assistant" && state !== "missing") state = r.partial ? "running" : r.ended === "done" ? "done" : "failed";
    if (r.role === "assistant" && declaredAt === null && readClosePhrase(r.content, phrases).verdict === "closable") said = true;
  }
  return state;
}

/** Did the person write after this moment? */
export function personWroteAfter(db: Database, sessionKey: string, at: string): boolean {
  return db.query(
    `SELECT 1 FROM messages WHERE session_key = ? AND role = 'user' AND timestamp > ? AND NOT COALESCE(${MACHINE_ROW_SQL}, 0) LIMIT 1`,
  ).get(sessionKey, at) !== null;
}

export function readOpenTopics(db: Database): OpenTopic[] {
  return db.query(
    `SELECT t.id, t.name, t.session_key AS sessionKey, t.provider,
            (SELECT MAX(m.sort_order) FROM messages m WHERE m.session_key = t.session_key) AS lastOrder,
            (SELECT s.kind FROM system_chats s WHERE s.topic_id = t.id) AS madeBy
       FROM topics t WHERE t.archived = 0 AND t.id NOT IN (SELECT topic_id FROM global_orchestrator_sessions)`,
  ).all() as OpenTopic[];
}

export function readDeclarations(db: Database): Map<string, CloseDeclaration> {
  const out = new Map<string, CloseDeclaration>();
  for (const r of db.query("SELECT * FROM chat_close_declarations").all() as Array<Record<string, string>>) {
    let waits: CloseWait[] = [];
    try { waits = JSON.parse(r.waits_json!) as CloseWait[]; } catch { /* an unreadable list waits for nothing it can name */ }
    out.set(r.topic_id!, { state: r.state === "waiting" ? "waiting" : "closable", reason: r.reason!, waits, declaredAt: r.declared_at! });
  }
  return out;
}

const CARD_COLUMNS = "id, text, status, archived, COALESCE(origin_topic_id, created_by_topic_id) AS opener, parent_task_id AS parent, topic_id AS topicId, assigned_topic_id AS assignedTopicId";

/** Every card not finished, by id. The `+` keeps the planner on the status index: the few open ones, not every card kept. */
export function readOpenCards(db: Database): Map<string, CardRow> {
  const list = db.query(`SELECT ${CARD_COLUMNS} FROM tasks WHERE +archived = 0 AND status IN ('backlog', 'todo', 'in_progress', 'review')`).all() as CardRow[];
  return new Map(list.map((c) => [c.id, c]));
}

/** The chats a card not finished runs in: the board closes those. */
export function chatsOfCards(cards: ReadonlyMap<string, CardRow>): Map<string, CardRow> {
  const out = new Map<string, CardRow>();
  for (const c of cards.values()) for (const t of [c.topicId, c.assignedTopicId]) if (t) out.set(t, c);
  return out;
}

/** The card an id names, whole or by its first 8 characters, only when it can be no other. */
export function findCard(db: Database, id: string): CardRow | null {
  const exact = db.query(`SELECT ${CARD_COLUMNS} FROM tasks WHERE id = ?`).get(id) as CardRow | null;
  if (exact || !/^[0-9a-f-]{8,35}$/i.test(id)) return exact;
  const list = db.query(`SELECT ${CARD_COLUMNS} FROM tasks WHERE id >= ? AND id < ? LIMIT 2`).all(id.toLowerCase(), `${id.toLowerCase()}g`) as CardRow[];
  return list.length === 1 ? list[0]! : null;
}

export const cardWait = (c: Pick<CardRow, "id" | "text">): CloseWait => ({ key: cardWaitKey(c.id), kind: "card", label: c.text.replace(/\s+/g, " ").trim().slice(0, 160), taskId: c.id });
export const prWait = (repo: string, prNumber: number): CloseWait => ({ key: prWaitKey(repo, prNumber), kind: "pr", label: "", repo, prNumber });

/** The waits the tables hold for each open chat, by topic id. */
export function readPending(db: Database, topics: readonly OpenTopic[], cards: ReadonlyMap<string, CardRow>, external: ReadonlyMap<string, AttentionTaskMap>, now: Date): Map<string, PendingFact[]> {
  const out = new Map<string, PendingFact[]>(topics.map((t) => [t.id, []]));
  const bySession = new Map(topics.map((t) => [t.sessionKey, t.id]));
  const add = (topicId: string | null | undefined, fact: PendingFact) => { if (topicId) out.get(topicId)?.push(fact); };

  // An outcome found but not delivered yet still has a turn to open: the chat is not done waiting.
  for (const w of db.query("SELECT session_key, repo, pr_number FROM pr_waits WHERE (state = 'open' AND expires_at > ?) OR wake_state = 'pending'").all(now.toISOString()) as Array<{ session_key: string; repo: string; pr_number: number }>) {
    add(bySession.get(w.session_key), prWait(w.repo, w.pr_number));
  }
  for (const c of cards.values()) {
    // A step whose parent the same chat opened is that card's checklist, not a second wait.
    if (c.parent && cards.get(c.parent)?.opener === c.opener) continue;
    add(c.opener, { ...cardWait(c), ...(c.status === "backlog" ? { parked: true } : {}) });
  }
  for (const [topicId, c] of chatsOfCards(cards)) add(topicId, cardWait(c));
  for (const q of db.query("SELECT id, topic_id, question FROM open_questions WHERE status = 'open'").all() as Array<{ id: string; topic_id: string; question: string }>) {
    add(q.topic_id, { key: `question:${q.id}`, kind: "question", label: q.question });
  }
  for (const g of db.query("SELECT id, topic_id, content FROM topic_goals WHERE status = 'active'").all() as Array<{ id: string; topic_id: string; content: string }>) {
    add(g.topic_id, { key: `goal:${g.id}`, kind: "goal", label: g.content });
  }
  for (const [sessionKey, tasks] of external) {
    for (const [id, t] of Object.entries(tasks)) {
      if (t.kind === "mail") add(bySession.get(sessionKey), { key: id, kind: "mail", label: t.label });
      if (t.kind === "scheduled") add(bySession.get(sessionKey), { key: id, kind: "job", label: t.label });
    }
  }
  return out;
}

/** The pull requests and cards that ended, among the ones `waits` name. */
export function readSettled(db: Database, waits: Iterable<CloseWait>, openCards: ReadonlyMap<string, CardRow>): Set<string> {
  const out = new Set((db.query("SELECT repo, pr_number FROM pull_request_ends").all() as Array<{ repo: string; pr_number: number }>).map((r) => prWaitKey(r.repo, r.pr_number)));
  // Done, archived or deleted: a card that is no longer open has nothing left to give.
  for (const w of waits) if (w.kind === "card" && w.taskId && !openCards.has(w.taskId)) out.add(w.key);
  return out;
}

/**
 * The waits a keep-open message states. A reference counts only when it is
 * certain (a pull request by URL, or by a number this chat already waited on in
 * one repository; a card by an id that names one card) and when the sentence
 * holds nothing else: otherwise it stays one wait nobody can check.
 */
export function resolveTextWaits(db: Database, sessionKey: string, phrase: ClosePhraseReading): CloseWait[] {
  if (phrase.verdict !== "keep-open") return [];
  const unresolved: CloseWait[] = [{ key: "other:said", kind: "other", label: phrase.reason }];
  if (!phrase.onlyRefs) return unresolved;
  const out: CloseWait[] = [];
  for (const ref of phrase.refs) {
    if (ref.kind === "card") {
      const card = findCard(db, ref.id);
      if (!card) return unresolved;
      out.push(cardWait(card));
      continue;
    }
    const known = ref.repo ? [{ repo: ref.repo }] : db.query("SELECT DISTINCT repo FROM pr_waits WHERE session_key = ? AND pr_number = ?").all(sessionKey, ref.prNumber) as Array<{ repo: string }>;
    if (known.length !== 1) return unresolved;
    out.push(prWait(known[0]!.repo, ref.prNumber));
  }
  return out;
}
