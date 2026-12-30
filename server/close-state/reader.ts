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
import { AUDIT_NOTICE_SQL, CARD_NOTICE_SQL, hasMachineMark, isAgentBlock, MACHINE_ROW_SQL } from "../../shared/prompt-number";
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
  /**
   * What the last assistant words say. The end-of-work turn is part of the same
   * ending, so its silence takes nothing back: the newest words with a verdict count.
   */
  phrase: ClosePhraseReading;
  /** The last row of the chat is the assistant message `phrase` was read from. */
  phraseIsLast: boolean;
  /** Nothing but the end-of-work turn came after those words. */
  stands: boolean;
  /** Those last words end by asking, or ask anything anywhere. */
  asks: boolean;
  questions: boolean;
  /** When something else last reached the chat (a person, a wake, another hook's turn): a declaration from before it is over. */
  brokenAt: string | null;
  /** The person's last message came after every assistant word. */
  unanswered: boolean;
  /** The last turn failed, was stopped or was cut: how it ended is on its row. */
  cutShort: boolean;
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

/** Past this many rows with nobody writing, the ending is not one to reason about. */
const TAIL_ROWS = 60;

/** A turn that ended any of these ways did not finish its work (`end_reason`, written by whoever closed the row). */
const CUT_SHORT: ReadonlySet<string> = new Set(["error", "stopped", "cut-by-restart", "closed-outside"]);

/** A channel turn carries the words of whoever wrote there inside the dispatcher's envelope (`server/usage/person-usage.ts` reads the same tag). */
const CHANNEL_AUTHOR = "<messaggio da="; // allow-italian: the tag the channels write

/**
 * Who opened a `user` row, for the verdict: the person, the end-of-work turn the
 * install declared, a row the turn before it took in (a resume, a steered message), or news of any
 * other kind (a wake, a goal's or another hook's turn, an agent's message).
 */
type Opener = "person" | "end-of-work" | "continued" | "news";

type Marks = Array<{ kind?: unknown; byPerson?: unknown; endOfWork?: unknown }>;

function marksOf(blocks: string | null): Marks {
  try { const v: unknown = JSON.parse(blocks ?? "[]"); if (Array.isArray(v)) return v; } catch { /* unreadable marks claim nothing: the person's */ }
  return [];
}

function openerOf(content: string | null, blocks: string | null): Opener {
  const marks = marksOf(blocks);
  // Read by the turn it joined (CHAT-QUEUE-08), though written after that turn's row.
  return marks.some((b) => b?.kind === "steered") ? "continued" : writerOf(content, marks);
}

/**
 * Did a person write this `user` row? A steered message opens no turn, yet its words
 * are still the person's: whoever collects their requests asks this, not `openerOf`.
 */
export function isPersonRow(content: string | null, blocks: string | null): boolean {
  return writerOf(content, marksOf(blocks)) === "person";
}

function writerOf(content: string | null, marks: Marks): Opener {
  const nudge = marks.find((b) => b?.kind === "hook-nudge");
  if (nudge) return nudge.byPerson ? "person" : nudge.endOfWork === true ? "end-of-work" : "news";
  if (marks.some((b) => b?.kind === "dispatched-envelope") && content?.includes(CHANNEL_AUTHOR)) return "person";
  if (hasMachineMark(marks) || marks.some((b) => b && isAgentBlock(b))) return "news";
  return marks.some((b) => b?.kind === "tool-budget-resume") ? "continued" : "person";
}

interface TailRow {
  rowid: number; role: string; content: string | null; at: string | null; position: number; partial: number; ended: string | null;
  /** The marks of a `user` row; the blocks of an assistant one are too heavy to read here. */
  marks: string | null;
  /** The card's service line: no words of the agent's and nothing that reached the chat. */
  cardNotice: number;
  /** The line of the request check: a machine row, though it is stored as a finished answer. */
  auditNotice: number;
}

// `INDEXED BY`: by `session_key` alone SQLite reads and sorts the whole chat for its last three rows.
// The index is as old as the table (001-initial.sql).
const ROWS_BACK = `SELECT rowid, role, content, timestamp AS at, sort_order AS position, COALESCE(partial, 0) AS partial, end_reason AS ended,
         CASE WHEN role = 'user' AND typeof(blocks) = 'text' THEN blocks END AS marks,
         CASE WHEN role = 'assistant' THEN ${CARD_NOTICE_SQL} END AS cardNotice,
         CASE WHEN role = 'assistant' THEN ${AUDIT_NOTICE_SQL} END AS auditNotice
    FROM messages INDEXED BY idx_messages_session_order WHERE session_key = ? ORDER BY sort_order DESC, timestamp IS NULL DESC, timestamp DESC, rowid DESC LIMIT ? OFFSET ?`;

/** What an assistant row is when no turn closed it: its blocks are asked for the few that decide. */
function noticeKind(db: Database, rowid: number): "stop-line" | "notice" | "failure" | null {
  const r = db.query(
    `SELECT blocks LIKE '%"kind":"goal-stop"%' AS stop, ${MACHINE_ROW_SQL} AS machine, blocks LIKE '%"kind":"error"%' AS failure
       FROM messages WHERE rowid = ? AND typeof(blocks) = 'text'`,
  ).get(rowid) as { stop: number; machine: number; failure: number } | null;
  return r === null ? null : r.stop ? "stop-line" : r.machine ? "notice" : r.failure ? "failure" : null;
}

/** Walks a chat back from its end: its last words, and whether anything reached it after them. */
export function readTail(db: Database, sessionKey: string, phrases: readonly string[]): ChatTail {
  const tail: ChatTail = {
    empty: true, unsettled: false, phrase: readClosePhrase(""), phraseIsLast: false, stands: false, asks: false, questions: false,
    brokenAt: null, unanswered: false, cutShort: false, lastAt: "", lastOrder: null,
  };
  let turnEnd = false;
  let words = false;
  let cardNotices = 0;
  const broke = (at: string | null) => { tail.brokenAt ??= at ?? "9"; };
  for (let row = 0, size = TAIL_PAGE; row < TAIL_ROWS; size *= 2) {
    const page = db.query(ROWS_BACK).all(sessionKey, size, row) as TailRow[];
    for (const m of page) {
      // The newest row dates the chat and places it, a card's line included.
      if (row === 0) { tail.empty = false; tail.lastAt = m.at ?? ""; tail.lastOrder = m.position; }
      const isLast = row++ === cardNotices;
      if (m.cardNotice) { cardNotices++; continue; }
      if (m.role === "user") {
        const opener = openerOf(m.content, m.marks);
        if (opener === "person" && !turnEnd && !words) tail.unanswered = true;
        if (opener === "person" || opener === "news") { broke(m.at); if (words) return tail; }
        continue;
      }
      if (m.role !== "assistant") continue;
      if (m.partial) { tail.unsettled = true; if (!turnEnd) tail.cutShort = turnEnd = true; continue; }
      const notice = m.auditNotice ? "notice" : m.ended === null ? noticeKind(db, m.rowid) : null;
      if (notice === "stop-line") continue;
      if (notice === "notice") { broke(m.at); if (words) return tail; continue; }
      if (!turnEnd && (m.ended !== null || notice === "failure")) { turnEnd = true; tail.cutShort = notice === "failure" || CUT_SHORT.has(m.ended!); }
      if (!m.content?.trim()) continue;
      const said = readClosePhrase(m.content, phrases);
      if (!words || (tail.phrase.verdict === null && said.verdict !== null)) { tail.phrase = said; tail.phraseIsLast = isLast; }
      words = true;
      tail.asks ||= said.asks;
      tail.questions ||= said.questions;
      // Something newer reached the chat: these words only tell what it still waited for.
      if (tail.brokenAt !== null) return tail;
      tail.stands = true;
    }
    if (page.length < size) return tail;
  }
  broke(null);
  return tail;
}

export type FollowUp = "done" | "missing";

/**
 * Is the end-of-work turn on record, once the chat said it can be closed? The
 * trace is in the rows (`services/hook-continuation.ts`): a user row whose
 * `hook-nudge` says `endOfWork`, and the `end_reason` of what answered it. Counted
 * only after the closing statement and since the person last wrote; the last
 * answer decides, so a turn cut by a restart and resumed counts as its resumption.
 */
export function readFollowUp(db: Database, sessionKey: string, declaredAt: string | null, phrases: readonly string[]): FollowUp {
  const rows = (db.query(ROWS_BACK).all(sessionKey, TAIL_ROWS, 0) as TailRow[]).map((r) => ({ ...r, opener: r.role === "user" ? openerOf(r.content, r.marks) : null }));
  const start = rows.findIndex((r) => r.opener === "person");
  let said = false;
  let asked = false;
  let done = false;
  for (const r of (start < 0 ? rows : rows.slice(0, start)).reverse()) {
    if (r.cardNotice) continue;
    if (declaredAt !== null && (r.at ?? "") > declaredAt) said = true;
    if (r.opener === "end-of-work" && said) { asked = true; done = false; }
    else if (r.opener === "news") asked = false;
    else if (r.role === "assistant" && asked) done = !r.partial && r.ended === "done";
    if (r.role === "assistant" && declaredAt === null && readClosePhrase(r.content, phrases).verdict === "closable") said = true;
  }
  return done ? "done" : "missing";
}

/** Did the person write after this moment, here or from a channel? */
export function personWroteAfter(db: Database, sessionKey: string, at: string): boolean {
  const rows = db.query(
    `SELECT content, CASE WHEN typeof(blocks) = 'text' THEN blocks END AS marks FROM messages WHERE session_key = ? AND role = 'user' AND timestamp > ?`,
  ).all(sessionKey, at) as Array<{ content: string | null; marks: string | null }>;
  return rows.some((r) => openerOf(r.content, r.marks) === "person");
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
      if (t.kind === "local") add(bySession.get(sessionKey), { key: id, kind: "local", label: t.label });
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
