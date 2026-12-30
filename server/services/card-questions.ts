/**
 * QUESTIONS A CARD ASKS WHILE ITS AGENT GOES ON (KANBAN-ASK-WORKING-01).
 *
 * The question is a row of `open_questions` that names the card. The answer given on the card is written on the same
 * row BEFORE anybody tries to deliver it, and the row says it was delivered only when the message that carries it is
 * stored in the agent's chat, or when the agent read it on the card during its turn (`answersReadIn`). So the row is the queue: a restart, a turn that dies or a session that changes leaves
 * the answer owed, and the dispatcher hands it over at the next turn boundary.
 */
import type { Database } from "bun:sqlite";
import { openQuestionAnswerLead, type OpenQuestion, type OwedAnswer, type OwedMessage } from "../../shared/open-questions";
import { keptStatement } from "../db/kept-statement";
import { CARD_STILL_OPEN, mapQuestionRow } from "./open-questions";

type Row = Record<string, unknown>;

export interface CardQuestions { open: OpenQuestion[]; owed: OwedAnswer[] }

const owedOf = (r: Row): OwedAnswer => ({ id: String(r.id), question: String(r.question), answer: String(r.answer), commentId: String(r.answer_comment_id ?? "") });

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

/** `change`: it takes the place of the answer already given. */
export type GivenAnswer = { id: string; answer: string; change?: true };
/** What an answer is for. `before`: the answer it takes the place of. */
export type QuestionOnCard = { question: string; before?: string };

/** The questions these answers are for, or null when one of them can no longer be answered on this card. */
export function questionsAnswered(db: Database, taskId: string, given: readonly GivenAnswer[]): QuestionOnCard[] | null {
  const open = cardQuestionsFor(db, [taskId]).get(taskId)?.open ?? [];
  const found = given.map((g): QuestionOnCard | undefined => {
    const asked = open.find((q) => q.id === g.id);
    if (asked || !g.change) return asked && { question: asked.question };
    const said = db.prepare(`SELECT question, answer FROM open_questions WHERE id = ? AND task_id = ? AND status = 'answered' AND answer IS NOT NULL AND ${CARD_STILL_OPEN}`)
      .get(g.id, taskId) as { question: string; answer: string } | null;
    return said ? { question: said.question, before: said.answer } : undefined;
  });
  return found.every((q) => q !== undefined) ? found : null;
}

/**
 * Writes the answers down, all of them or none: from here on they are owed to the agent. False when one of them found
 * its question closed: somebody answered first, from another device, and nothing is written.
 */
export function recordAnswers(db: Database, given: readonly GivenAnswer[], commentId: string): boolean {
  const write = db.prepare("UPDATE open_questions SET status = 'answered', answer = ?, answer_comment_id = ?, closed_at = ?, delivered_at = NULL WHERE id = ? AND (status = 'open' OR (? AND status = 'answered'))");
  const at = new Date().toISOString();
  const all = db.transaction(() => {
    for (const g of given) if (write.run(g.answer, commentId, at, g.id, g.change === true).changes === 0) throw CLOSED;
  });
  try { all(); return true; } catch (err) { if (err === CLOSED) return false; throw err; }
}
/** Takes back what the transaction had written. */
const CLOSED = Symbol("question closed");

/** The answers owed to a card's agent, or null when it has them all. */
export function owedAnswersMessage(db: Database, taskId: string): OwedMessage | null {
  let rows: Row[] = [];
  try {
    rows = keptStatement(db, "SELECT id, question, answer, answer_comment_id FROM open_questions WHERE task_id = ? AND answer IS NOT NULL AND delivered_at IS NULL ORDER BY closed_at ASC, rowid ASC").all(taskId) as Row[];
  } catch { return null; }
  if (rows.length === 0) return null;
  const answers = rows.map(owedOf);
  return {
    text: answers.map((a) => `${openQuestionAnswerLead(a)} ${a.answer}`).join("\n\n"),
    commentIds: [...new Set(answers.map((a) => a.commentId).filter(Boolean))],
    answers,
  };
}

/** These very answers are with the agent. One changed meanwhile is another answering of the same row, and stays owed. */
export function setDelivered(db: Database, answers: readonly OwedAnswer[]): void {
  const mark = db.prepare("UPDATE open_questions SET delivered_at = ? WHERE id = ? AND COALESCE(answer_comment_id, '') = ?");
  const at = new Date().toISOString();
  for (const a of answers) mark.run(at, a.id, a.commentId);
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
