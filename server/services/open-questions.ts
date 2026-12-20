/**
 * Open questions: a question the agent pins above the chat WITHOUT stopping its turn.
 *
 * `ask_user_question` blocks the turn and expires; a question written as plain text
 * scrolls away in a long chat. This sits in between: a row per question that stays
 * until the person answers (the answer goes back to the agent as a normal chat
 * message) or the agent withdraws it. Rows are in the DB, so they survive a reload
 * and a server restart.
 */
import type { Database } from "bun:sqlite";

import type { OpenQuestion } from "../../shared/open-questions";
export type { OpenQuestion };
export type OpenQuestionOption = OpenQuestion["options"][number];

const MAX_OPTIONS = 6;
const MAX_QUESTION_CHARS = 600;

function mapRow(r: Record<string, unknown>): OpenQuestion {
  let options: OpenQuestionOption[] = [];
  try { options = JSON.parse(String(r.options_json)) as OpenQuestionOption[]; } catch { /* a bad row shows no options */ }
  return {
    id: String(r.id),
    topicId: String(r.topic_id),
    question: String(r.question),
    options,
    createdAt: String(r.created_at),
  };
}

/** Keeps what the panel can draw: non-empty labels, one recommended at most. */
export function normalizeOptions(raw: unknown): OpenQuestionOption[] {
  if (!Array.isArray(raw)) return [];
  const out: OpenQuestionOption[] = [];
  let recommended = false;
  for (const o of raw) {
    const item = (typeof o === "string" ? { label: o } : o) as Partial<OpenQuestionOption> | null;
    const label = String(item?.label ?? "").trim();
    if (!label) continue;
    const opt: OpenQuestionOption = { label };
    const description = String(item?.description ?? "").trim();
    if (description) opt.description = description;
    if (item?.recommended === true && !recommended) { opt.recommended = true; recommended = true; }
    out.push(opt);
    if (out.length >= MAX_OPTIONS) break;
  }
  return out;
}

export function listOpenQuestions(db: Database, topicId: string): OpenQuestion[] {
  const rows = db
    .prepare("SELECT * FROM open_questions WHERE topic_id = ? AND status = 'open' ORDER BY created_at ASC, rowid ASC")
    .all(topicId) as Record<string, unknown>[];
  return rows.map(mapRow);
}

/** Every open question of every chat, oldest first: what the hub lists. */
export function listAllOpenQuestions(db: Database): OpenQuestion[] {
  const rows = db
    .prepare("SELECT * FROM open_questions WHERE status = 'open' ORDER BY created_at ASC, rowid ASC")
    .all() as Record<string, unknown>[];
  return rows.map(mapRow);
}

export function askOpenQuestion(
  db: Database,
  input: { topicId: string; question: string; options: OpenQuestionOption[] },
): OpenQuestion {
  const question = input.question.trim().slice(0, MAX_QUESTION_CHARS);
  // The same sentence asked twice while still open is one question, not two.
  const same = listOpenQuestions(db, input.topicId).find((q) => q.question === question);
  if (same) return same;
  const id = crypto.randomUUID();
  db.prepare(
    "INSERT INTO open_questions (id, topic_id, question, options_json, status, created_at) VALUES (?, ?, ?, ?, 'open', ?)",
  ).run(id, input.topicId, question, JSON.stringify(input.options), new Date().toISOString());
  return mapRow(db.prepare("SELECT * FROM open_questions WHERE id = ?").get(id) as Record<string, unknown>);
}

/** Closes an open question of this topic; false when there is none such. */
export function closeOpenQuestion(
  db: Database,
  topicId: string,
  id: string,
  status: "answered" | "withdrawn",
): OpenQuestion | null {
  const row = db
    .prepare("SELECT * FROM open_questions WHERE id = ? AND topic_id = ? AND status = 'open'")
    .get(id, topicId) as Record<string, unknown> | undefined;
  if (!row) return null;
  db.prepare("UPDATE open_questions SET status = ?, closed_at = ? WHERE id = ?").run(status, new Date().toISOString(), id);
  return mapRow(row);
}
