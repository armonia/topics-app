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

import { cleanImageRef, cleanImageRefs, questionImageRefs } from "../../shared/ask-images";
import { answersOpenQuestion, type OpenQuestion } from "../../shared/open-questions";
export type { OpenQuestion };
export type OpenQuestionOption = OpenQuestion["options"][number];

const MAX_OPTIONS = 6;
const MAX_QUESTION_CHARS = 600;

type QuestionBody = Pick<OpenQuestion, "options" | "images"> & {
  /** The server pinned it from the agent's report (`declared-wait.ts`), not the agent with its tool. */
  declared?: boolean;
};

/**
 * `options_json` holds the option list, or `{ images, options }` when the
 * question carries pictures of its own or was `declared`: every row written
 * before the pictures is a list, and stays one.
 */
function encodeBody({ images, options, declared }: QuestionBody): string {
  if (!images?.length && !declared) return JSON.stringify(options);
  return JSON.stringify({ ...(images?.length ? { images } : {}), ...(declared ? { declared } : {}), options });
}

function decodeBody(json: string): QuestionBody {
  try {
    const body = JSON.parse(json) as OpenQuestionOption[] | QuestionBody;
    return Array.isArray(body) ? { options: body } : { images: cleanImageRefs(body.images), options: body.options ?? [], ...(body.declared ? { declared: true } : {}) };
  } catch {
    return { options: [] }; // a bad row shows no options
  }
}

function mapRow(r: Record<string, unknown>): OpenQuestion {
  const { images, options } = decodeBody(String(r.options_json));
  return {
    id: String(r.id),
    topicId: String(r.topic_id),
    question: String(r.question),
    ...(images?.length ? { images } : {}),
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
    const image = cleanImageRef(item?.image);
    if (image) opt.image = image;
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

/** The open questions of a chat that the server pinned from the agent's report. */
export function listDeclaredQuestions(db: Database, topicId: string): OpenQuestion[] {
  const rows = db
    .prepare("SELECT * FROM open_questions WHERE topic_id = ? AND status = 'open'")
    .all(topicId) as Record<string, unknown>[];
  return rows.filter((r) => decodeBody(String(r.options_json)).declared).map(mapRow);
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
  input: { topicId: string; question: string } & QuestionBody,
): OpenQuestion {
  const question = input.question.trim().slice(0, MAX_QUESTION_CHARS);
  const read = (id: string) => mapRow(db.prepare("SELECT * FROM open_questions WHERE id = ?").get(id) as Record<string, unknown>);
  // The same sentence asked twice while still open is one question, not two.
  // Asked again WITH pictures, it is the agent adding the ones it forgot.
  const same = listOpenQuestions(db, input.topicId).find((q) => q.question === question);
  if (same) {
    if (questionImageRefs([input]).length === 0) return same;
    db.prepare("UPDATE open_questions SET options_json = ? WHERE id = ?").run(encodeBody(input), same.id);
    return read(same.id);
  }
  const id = crypto.randomUUID();
  db.prepare(
    "INSERT INTO open_questions (id, topic_id, question, options_json, status, created_at) VALUES (?, ?, ?, ?, 'open', ?)",
  ).run(id, input.topicId, question, encodeBody(input), new Date().toISOString());
  return read(id);
}

/** The shortest id prefix that names a question: the one the answer message shows the agent. */
const SHORT_ID_CHARS = 8;

/** The open question this id names: whole, or the short id when only one matches. */
function findOpenQuestion(db: Database, topicId: string, id: string): OpenQuestion | null {
  const matches = listOpenQuestions(db, topicId).filter((q) => q.id === id || (id.length >= SHORT_ID_CHARS && q.id.startsWith(id)));
  return matches.length === 1 ? matches[0]! : null;
}

/**
 * Closes the questions a stored user message answers; returns the topic when
 * any closed. The arrival of the message is the answer: a second request from
 * the client could be lost with a reload, a restart or a turn that never ends,
 * and the person was asked again.
 */
export function closeQuestionsAnsweredBy(db: Database, sessionKey: string, content: string): string | null {
  const topic = db.prepare("SELECT id FROM topics WHERE session_key = ?").get(sessionKey) as { id: string } | null;
  if (!topic) return null;
  const answered = listOpenQuestions(db, topic.id).filter((q) => answersOpenQuestion(content, q));
  for (const q of answered) closeOpenQuestion(db, topic.id, q.id, "answered");
  return answered.length > 0 ? topic.id : null;
}

/** Closes an open question of this topic, by whole or short id; null when there is none such. */
export function closeOpenQuestion(
  db: Database,
  topicId: string,
  id: string,
  status: "answered" | "withdrawn",
): OpenQuestion | null {
  const open = findOpenQuestion(db, topicId, id);
  if (!open) return null;
  db.prepare("UPDATE open_questions SET status = ?, closed_at = ? WHERE id = ?").run(status, new Date().toISOString(), open.id);
  return open;
}

function formatAge(createdAt: string, now: Date): string {
  const ms = now.getTime() - Date.parse(createdAt);
  if (!Number.isFinite(ms) || ms < 60_000) return "open for less than a minute";
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `open for ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `open for ${hours} h`;
  return `open for ${Math.floor(hours / 24)} days`;
}

/**
 * The system block that reminds the agent of its own pinned questions on every turn.
 *
 * Without it a question asked three turns ago is out of the model's sight: it goes on
 * with the recommended option while the strip still asks the person to decide, for hours.
 * Pure on purpose (rows and clock in, text out), so the age is testable without a DB.
 * Null when nothing is open: no questions, no block.
 */
export function openQuestionsContextContent(questions: OpenQuestion[], now: Date): string | null {
  if (!questions.length) return null;
  const lines = ["Questions you pinned above the chat that the person has not answered yet:"];
  for (const q of questions) {
    lines.push("", `- id ${q.id} (${formatAge(q.createdAt, now)}): ${q.question}`);
    const recommended = q.options.find((o) => o.recommended);
    if (recommended) lines.push(`  Your recommended option: ${recommended.label}`);
  }
  lines.push(
    "",
    "If a question is overtaken, or you are already doing its recommended option, withdraw it now with withdraw_open_question(id): a question left open asks the person to decide something already decided.",
    "If the answer is still needed, leave it pinned and do not ask it again.",
  );
  return lines.join("\n");
}
