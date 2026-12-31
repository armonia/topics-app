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

import { parsePersonAskClass } from "../../shared/ask-class";
import { cleanImageRef, cleanImageRefs, questionImageRefs } from "../../shared/ask-images";
import { answersOpenQuestion, carriesThisAnswer, type OpenQuestion } from "../../shared/open-questions";
export type { OpenQuestion };
export type OpenQuestionOption = OpenQuestion["options"][number];

const MAX_OPTIONS = 6;
const MAX_QUESTION_CHARS = 600;

/** `declared`: the server pinned it from a report (OPENQ-14) and may withdraw it. */
type QuestionBody = Pick<OpenQuestion, "class" | "options" | "images" | "short" | "yes"> & { declared?: boolean };

/**
 * `options_json` holds `{ class, images, declared, options }`. Rows written before
 * the class are a plain option list, or `{ images, options }`, and still read.
 */
function encodeBody({ class: askClass, images, options, declared, short, yes }: QuestionBody): string {
  if (!askClass && !images?.length && !declared && !short && !yes) return JSON.stringify(options);
  return JSON.stringify({
    ...(askClass ? { class: askClass } : {}),
    ...(images?.length ? { images } : {}),
    ...(declared ? { declared: true } : {}),
    ...(short ? { short } : {}),
    ...(yes ? { yes } : {}),
    options,
  });
}

function decodeBody(json: string): QuestionBody {
  try {
    const body = JSON.parse(json) as OpenQuestionOption[] | QuestionBody;
    if (Array.isArray(body)) return { options: body };
    return {
      class: parsePersonAskClass(body.class) ?? undefined,
      images: cleanImageRefs(body.images),
      declared: body.declared === true,
      short: typeof body.short === "string" ? body.short : undefined,
      yes: typeof body.yes === "string" ? body.yes : undefined,
      options: body.options ?? [],
    };
  } catch {
    return { options: [] }; // a bad row shows no options
  }
}

/** A row of `open_questions` as the clients read it. */
export function mapQuestionRow(r: Record<string, unknown>): OpenQuestion {
  const { class: askClass, images, options, short, yes } = decodeBody(String(r.options_json));
  return {
    id: String(r.id),
    topicId: String(r.topic_id),
    ...(r.task_id ? { taskId: String(r.task_id) } : {}),
    question: String(r.question),
    ...(askClass ? { class: askClass } : {}),
    ...(images?.length ? { images } : {}),
    ...(short ? { short } : {}),
    ...(yes ? { yes } : {}),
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

/** A question of a card that is closed or gone asks nobody anything: it is not listed, whatever its row says. */
export const CARD_STILL_OPEN = "(task_id IS NULL OR EXISTS (SELECT 1 FROM tasks t WHERE t.id = open_questions.task_id AND t.archived = 0 AND t.status != 'done'))";

export function listOpenQuestions(db: Database, topicId: string): OpenQuestion[] {
  const rows = db
    .prepare(`SELECT * FROM open_questions WHERE topic_id = ? AND status = 'open' AND ${CARD_STILL_OPEN} ORDER BY created_at ASC, rowid ASC`)
    .all(topicId) as Record<string, unknown>[];
  return rows.map(mapQuestionRow);
}

/** Every open question of every chat, oldest first: what the hub lists. */
export function listAllOpenQuestions(db: Database): OpenQuestion[] {
  const rows = db
    .prepare(`SELECT * FROM open_questions WHERE status = 'open' AND ${CARD_STILL_OPEN} ORDER BY created_at ASC, rowid ASC`)
    .all() as Record<string, unknown>[];
  return rows.map(mapQuestionRow);
}

/** The questions of the chats still here: an archived chat asks nobody, and a card's are read with the card. */
export function listChatQuestions(db: Database): OpenQuestion[] {
  const live = new Set((db.prepare("SELECT id FROM topics WHERE archived = 0 AND id IN (SELECT topic_id FROM open_questions WHERE status = 'open')").all() as { id: string }[]).map((t) => t.id));
  return listAllOpenQuestions(db).filter((q) => !q.taskId && live.has(q.topicId));
}

/** The open questions the server pinned from a report, oldest first. */
export function listDeclaredQuestions(db: Database, topicId: string): OpenQuestion[] {
  const rows = db
    .prepare("SELECT * FROM open_questions WHERE topic_id = ? AND status = 'open' ORDER BY created_at ASC, rowid ASC")
    .all(topicId) as Record<string, unknown>[];
  return rows.filter((r) => decodeBody(String(r.options_json)).declared).map(mapQuestionRow);
}

/** How long a question has been waiting, in the agent's words. */
function formatAge(createdAt: string, now: number): string {
  const minutes = Math.floor((now - Date.parse(createdAt)) / 60_000);
  if (!(minutes >= 1)) return "open for less than a minute";
  if (minutes < 60) return `open for ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `open for ${hours} h` : `open for ${Math.floor(hours / 24)} days`;
}

/** What the agent reads on every turn about its unanswered questions (OPENQ-15). */
export function openQuestionsContextContent(questions: OpenQuestion[], now = Date.now()): string | null {
  if (questions.length === 0) return null;
  const lines = ["Questions you pinned above the chat that the person has not answered yet:", ""];
  for (const q of questions) {
    lines.push(`- id ${q.id} (${formatAge(q.createdAt, now)}): ${q.question}`);
    const pick = q.options.find((o) => o.recommended);
    if (pick) lines.push(`  Your recommended option: ${pick.label}`);
  }
  lines.push(
    "",
    "If a question is overtaken, or you are already doing its recommended option, withdraw it now with withdraw_open_question(id): a question left open asks the person to decide something already decided.",
    "If the answer is still needed, leave it pinned and do not ask it again.",
  );
  return lines.join("\n");
}

export function askOpenQuestion(
  db: Database,
  input: { topicId: string; question: string; taskId?: string | null } & QuestionBody,
): OpenQuestion {
  const question = input.question.trim().slice(0, MAX_QUESTION_CHARS);
  const read = (id: string) => mapQuestionRow(db.prepare("SELECT * FROM open_questions WHERE id = ?").get(id) as Record<string, unknown>);
  // The same sentence asked twice while still open is one question, not two.
  // Asked again WITH pictures, it is the agent adding the ones it forgot.
  const same = listOpenQuestions(db, input.topicId).find((q) => q.question === question);
  if (same) {
    // Without pictures only the class moves: options and pictures already there stay.
    // A question the server had pinned from a report becomes the agent's, options and all.
    const wasDeclared = listDeclaredQuestions(db, input.topicId).some((q) => q.id === same.id);
    const body = wasDeclared || questionImageRefs([input]).length > 0 ? input : { ...same, class: input.class, short: input.short ?? same.short, yes: input.yes ?? same.yes };
    db.prepare("UPDATE open_questions SET options_json = ?, task_id = COALESCE(?, task_id) WHERE id = ?").run(encodeBody(body), input.taskId ?? null, same.id);
    return read(same.id);
  }
  const id = crypto.randomUUID();
  db.prepare(
    "INSERT INTO open_questions (id, topic_id, task_id, question, options_json, status, created_at) VALUES (?, ?, ?, ?, ?, 'open', ?)",
  ).run(id, input.topicId, input.taskId ?? null, question, encodeBody(input), new Date().toISOString());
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
  // The board is asked only when these words answer something: a message is stored whatever state the board is in.
  const words = db.prepare("SELECT id, question FROM open_questions WHERE topic_id = ? AND status = 'open'").all(topic.id) as { id: string; question: string }[];
  const answered = words.some((q) => answersOpenQuestion(content, q)) ? listOpenQuestions(db, topic.id).filter((q) => answersOpenQuestion(content, q)) : [];
  for (const q of answered) closeOpenQuestion(db, topic.id, q.id, "answered");
  return markAnswersDelivered(db, topic.id, content) || answered.length > 0 ? topic.id : null;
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

/** Marks as delivered the answers given on a card that `content`, a message just stored in this chat, carries. True when any was. */
function markAnswersDelivered(db: Database, topicId: string, content: string): boolean {
  const owed = db.prepare("SELECT id, question, answer FROM open_questions WHERE topic_id = ? AND answer IS NOT NULL AND delivered_at IS NULL").all(topicId) as { id: string; question: string; answer: string }[];
  const carried = owed.filter((a) => carriesThisAnswer(content, a));
  const mark = db.prepare("UPDATE open_questions SET delivered_at = ? WHERE id = ?");
  for (const a of carried) mark.run(new Date().toISOString(), a.id);
  return carried.length > 0;
}
