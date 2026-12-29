/**
 * QUESTIONS A CARD ASKS WHILE ITS AGENT GOES ON (KANBAN-ASK-WORKING-01).
 *
 * The question is a row of `open_questions` that names the card. The answer given on the card is written on the same
 * row BEFORE anybody tries to deliver it, and the row says it was delivered only when the message that carries it is
 * stored in the agent's chat. So the row is the queue: a restart, a turn that dies or a session that changes leaves
 * the answer owed, and the dispatcher hands it over at the next turn boundary.
 */
import type { Database } from "bun:sqlite";
import { openQuestionAnswerLead, type OpenQuestion, type OwedAnswer } from "../../shared/open-questions";
import { keptStatement } from "../db/kept-statement";
import { mapQuestionRow } from "./open-questions";

type Row = Record<string, unknown>;

export interface CardQuestions { open: OpenQuestion[]; owed: OwedAnswer[] }

const owedOf = (r: Row): OwedAnswer => ({ id: String(r.id), question: String(r.question), answer: String(r.answer) });

/** The open questions and the answers still owed to the agent, for the cards of a batch. A schema without the columns has none. */
export function cardQuestionsFor(db: Database, taskIds: readonly string[]): Map<string, CardQuestions> {
  const out = new Map<string, CardQuestions>();
  if (taskIds.length === 0) return out;
  let rows: Row[] = [];
  try {
    rows = keptStatement(db,
      `SELECT * FROM open_questions WHERE task_id IN (SELECT value FROM json_each(?))
          AND (status = 'open' OR (answer IS NOT NULL AND delivered_at IS NULL))
        ORDER BY created_at ASC, rowid ASC`,
    ).all(JSON.stringify(taskIds)) as Row[];
  } catch { return out; }
  for (const r of rows) {
    const id = String(r.task_id);
    const known = out.get(id) ?? { open: [], owed: [] };
    if (r.status === "open") known.open.push(mapQuestionRow(r)); else known.owed.push(owedOf(r));
    out.set(id, known);
  }
  return out;
}

/** The card a chat works for, when it is still open. */
export function openCardOfTopic(db: Database, topicId: string): string | null {
  const r = db.prepare("SELECT id FROM tasks WHERE assigned_topic_id = ? AND archived = 0 AND status != 'done' ORDER BY updated_at DESC LIMIT 1").get(topicId) as { id: string } | null;
  return r?.id ?? null;
}

/** The questions of a card follow it to its new chat, whose agent reads them on every turn. */
export function moveQuestionsToTopic(db: Database, taskId: string, topicId: string): void {
  try { db.prepare("UPDATE open_questions SET topic_id = ? WHERE task_id = ? AND (status = 'open' OR (answer IS NOT NULL AND delivered_at IS NULL))").run(topicId, taskId); }
  catch { /* a reduced schema has no questions */ }
}

export type GivenAnswer = { id: string; answer: string };

/** The questions these answers are for, or null when one of them is no longer open on this card. */
export function questionsAnswered(db: Database, taskId: string, given: readonly GivenAnswer[]): OpenQuestion[] | null {
  const open = cardQuestionsFor(db, [taskId]).get(taskId)?.open ?? [];
  const found = given.map((g) => open.find((q) => q.id === g.id));
  return found.every((q) => q !== undefined) ? (found as OpenQuestion[]) : null;
}

/** Writes the answers down: from here on they are owed to the agent. */
export function recordAnswers(db: Database, given: readonly GivenAnswer[], commentId: string): void {
  const write = db.prepare("UPDATE open_questions SET status = 'answered', answer = ?, answer_comment_id = ?, closed_at = ? WHERE id = ? AND status = 'open'");
  const at = new Date().toISOString();
  db.transaction(() => { for (const g of given) write.run(g.answer, commentId, at, g.id); })();
}

/** The answers owed to a card's agent as the one message that hands them over, and the comments it delivers. */
export function owedAnswersMessage(db: Database, taskId: string): { text: string; commentIds: string[]; ids: string[] } | null {
  let rows: Row[] = [];
  try {
    rows = keptStatement(db, "SELECT id, question, answer, answer_comment_id FROM open_questions WHERE task_id = ? AND answer IS NOT NULL AND delivered_at IS NULL ORDER BY closed_at ASC, rowid ASC").all(taskId) as Row[];
  } catch { return null; }
  if (rows.length === 0) return null;
  return {
    text: rows.map((r) => `${openQuestionAnswerLead(owedOf(r))} ${String(r.answer)}`).join("\n\n"),
    commentIds: [...new Set(rows.map((r) => r.answer_comment_id).filter((id): id is string => typeof id === "string" && !!id))],
    ids: rows.map((r) => String(r.id)),
  };
}

/** Somebody else took charge of handing these over (the node that runs the card). */
export function setDelivered(db: Database, ids: readonly string[]): void {
  const mark = db.prepare("UPDATE open_questions SET delivered_at = ? WHERE id = ?");
  const at = new Date().toISOString();
  for (const id of ids) mark.run(at, id);
}

/**
 * The questions of a card that runs on a node, as the node lists them now: new ones appear here under the same id, the
 * ones the node no longer lists were withdrawn there. `topic_id` holds the card itself: its chat is on the other machine.
 */
export function mirrorNodeQuestions(db: Database, taskId: string, listed: readonly OpenQuestion[]): boolean {
  const known = db.prepare("SELECT id, status FROM open_questions WHERE task_id = ?").all(taskId) as { id: string; status: string }[];
  const here = `task:${taskId}`;
  let changed = false;
  for (const q of listed) {
    if (known.some((k) => k.id === q.id)) continue;
    db.prepare("INSERT OR IGNORE INTO open_questions (id, topic_id, task_id, question, options_json, status, created_at) VALUES (?, ?, ?, ?, ?, 'open', ?)")
      .run(q.id, here, taskId, q.question, JSON.stringify({ ...(q.class ? { class: q.class } : {}), ...(q.images?.length ? { images: q.images } : {}), options: q.options }), q.createdAt);
    changed = true;
  }
  const mine = db.prepare("SELECT id FROM open_questions WHERE task_id = ? AND topic_id = ? AND status = 'open'").all(taskId, here) as { id: string }[];
  for (const { id } of mine) {
    if (listed.some((q) => q.id === id)) continue;
    db.prepare("UPDATE open_questions SET status = 'withdrawn', closed_at = ? WHERE id = ?").run(new Date().toISOString(), id);
    changed = true;
  }
  return changed;
}
