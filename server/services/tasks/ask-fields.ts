/**
 * THE RULE FOR A QUESTION TO A PERSON, in one place. Beside the question the asker says it in one sentence
 * (`human_ask_short`), what a yes does (`human_ask_yes`), what kind of thing is asked (`human_ask_kind`), the answers
 * of a choice (`human_ask_options`) and which questions go with it (`human_ask_topic`). The server refuses what is
 * missing or unreadable, saying how to rewrite it, and derives none of it from the long text.
 * Kept on the row (`tasks.human_ask_fields`) WITH the question they belong to: a rewritten question drops them.
 * Twin of `native/server-tasks/src/service/ask_fields.rs`.
 */
import { ASK_KINDS, type AskKind } from "../../../shared/open-questions";
import type { Database } from "bun:sqlite";
import { isApprovalOnly, askNeedsPerson } from "../../../shared/workflow";
import { parseQuestionBlock, pendingQuestionComment, questionAsksHuman, type PendingQuestionComment } from "../../../shared/board";
import type { AskAnswers, AskAnswersPatch } from "../../../shared/open-questions";

export const MIN_ASK_OPTIONS = 2;
export const MAX_ASK_OPTIONS = 6;
/** A button's words, its short explanation included: past this it is a paragraph, not a choice. */
export const MAX_ASK_OPTION_CHARS = 200;
export const MAX_ASK_SHORT_CHARS = 90;
export const MAX_ASK_YES_CHARS = 140;
export const MAX_ASK_TOPIC_CHARS = 60;

/** The fields as a call carries them, read as they come. */
export interface SentAskFields { options?: unknown; short?: unknown; yes?: unknown; kind?: unknown; topic?: unknown }
export interface AskError { field: string; reason: string }

/** Names of products that look like a file. */
const NOT_A_FILE = ["node.js", "next.js", "vue.js", "three.js", "nuxt.js", "express.js", "chart.js"];
const CODE_FILE = /\b[\w-]+(?:\.[\w-]+)*\.(?:ts|tsx|js|jsx|mjs|cjs|rs|py|rb|go|java|kt|swift|sh|zsh|sql|json|jsonl|toml|yaml|yml|md|css|scss|html|cpp|plist|lock|env)\b/gi;
const HEX_RUN = /\b(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{7,40})\b/gi;

/** What a sentence for a person may not hold, each with the same question said so that they can read it. */
const FORMS: readonly { what: string; find: (text: string) => string | undefined; instead: string }[] = [
  { what: "a command in backticks", find: (t) => /`[^`]*`?/.exec(t)?.[0], instead: "«Rilancio le prove?» rather than «Lancio `bun test`?»" },
  { what: "a card or pull request number", find: (t) => /#\d+|\b(?:PR|pull request|card|issue)\s*#?\d+\b/i.exec(t)?.[0], instead: "«Unisco la modifica dei colori?» rather than «Unisco la #437?»" },
  { what: "a hash or an id", find: (t) => t.match(HEX_RUN)?.find((w) => /\d/.test(w) && /[a-f]/i.test(w)), instead: "«Torno alla versione di ieri?» rather than «Torno a 9f86d08?»" },
  { what: "a file path", find: (t) => /(?:^|[\s("'«“[])((?:~\/|\/)[\w.~-]+)/.exec(t)?.[1], instead: "«Cancello le copie vecchie sul server?» rather than «Cancello /srv/copie?»" },
  { what: "a code file name", find: (t) => t.match(CODE_FILE)?.find((w) => !NOT_A_FILE.includes(w.toLowerCase())), instead: "«Cambio le regole dei permessi?» rather than «Cambio permissions.ts?»" },
];

/** Why a sentence for a person cannot be taken, or null: one line, short enough, nothing only an agent reads. */
export function sentenceRefusal(value: unknown, max: number): string | null {
  if (typeof value !== "string" || !value.trim() || value.includes("\n")) return "one sentence on one line, not empty";
  const text = value.trim();
  if (text.length > max) return `at most ${max} characters, got ${text.length}: the detail stays in the long text`;
  for (const form of FORMS) {
    const found = form.find(text);
    if (found !== undefined) return `holds ${form.what} («${found}»). The person reads this sentence alone: say what the thing is, ${form.instead}.`;
  }
  return null;
}

const ANSWERS_HINT = `human_ask_options=["<your pick> (recommended)", "<the other answer>"] (${MIN_ASK_OPTIONS} to ${MAX_ASK_OPTIONS}, one line each; " (consigliata)" in Italian)`;
const sentence = (value: unknown): boolean => value !== undefined && value !== null;
const listed = (options: unknown): options is string[] => Array.isArray(options) && options.length > 0;

/**
 * What is wrong with the fields of one question. `required`: it is a person's question, so what its kind needs must be
 * there; anywhere else only what was sent is judged.
 */
export function askFieldErrors(sent: SentAskFields, required: boolean): AskError[] {
  if (sentence(sent.kind) && !ASK_KINDS.includes(sent.kind as AskKind)) {
    return [{ field: "human_ask_kind", reason: `expected one of: ${ASK_KINDS.join(", ")}` }];
  }
  const kind = (sent.kind ?? "choice") as AskKind;
  const errors: AskError[] = [];
  const refuse = (field: string, reason: string | null) => { if (reason) errors.push({ field, reason }); };
  if (sentence(sent.short)) refuse("human_ask_short", sentenceRefusal(sent.short, MAX_ASK_SHORT_CHARS));
  else if (required) refuse("human_ask_short", `a question for a person comes in one sentence of at most ${MAX_ASK_SHORT_CHARS} characters, e.g. human_ask_short="Unisco la modifica dei colori?".`);
  if (sentence(sent.yes)) refuse("human_ask_yes", kind === "choice" ? sentenceRefusal(sent.yes, MAX_ASK_YES_CHARS) : `read only with human_ask_kind="choice": leave it out`);
  else if (required && kind === "choice") refuse("human_ask_yes", `say what a yes does, in one sentence of at most ${MAX_ASK_YES_CHARS} characters, e.g. human_ask_yes="La modifica entra e arriva a tutti col prossimo aggiornamento.".`);
  if (sentence(sent.options)) refuse("human_ask_options", optionsRefusal(sent.options, kind));
  else if (required && kind === "choice") refuse("human_ask_options", `a choice comes with its answers: ${ANSWERS_HINT}. Not a choice? Say what it is with human_ask_kind="open" (free words), "password", "phone", "hands" or "news" (nothing to decide).`);
  if (sentence(sent.topic)) refuse("human_ask_topic", typeof sent.topic === "string" && sent.topic.trim() && !sent.topic.includes("\n") && sent.topic.length <= MAX_ASK_TOPIC_CHARS ? null : `a short key on one line, at most ${MAX_ASK_TOPIC_CHARS} characters`);
  return errors;
}

function optionsRefusal(options: unknown, kind: AskKind): string | null {
  if (!Array.isArray(options) || !options.every((o) => typeof o === "string")) return "expected a list of strings";
  if (kind === "news") return "news has one answer, «I read it»: send no options";
  if (options.length < MIN_ASK_OPTIONS || options.length > MAX_ASK_OPTIONS) return `expected ${MIN_ASK_OPTIONS} to ${MAX_ASK_OPTIONS} answers, got ${options.length}`;
  if (options.some((o) => !o.trim() || o.includes("\n") || o.length > MAX_ASK_OPTION_CHARS)) return `each answer is one line, not empty, at most ${MAX_ASK_OPTION_CHARS} characters`;
  return null;
}

export const sentAnyAskField = (sent: SentAskFields): boolean => [sent.options, sent.short, sent.yes, sent.kind, sent.topic].some(sentence);

/** An agent's `human_ask` and its fields: the errors, none when it may be written. */
export function deliveryAskErrors(ask: unknown, askClass: unknown, sent: SentAskFields): AskError[] {
  if (typeof ask !== "string" || !ask.trim()) {
    return sentAnyAskField(sent) ? [{ field: "human_ask", reason: "these fields say a question: send `human_ask` in the same call" }] : [];
  }
  // The server's own reading of whose question it is: a technical one goes back to an agent, not to a person.
  return askFieldErrors(sent, askNeedsPerson(ask, typeof askClass === "string" ? askClass : null));
}

/** A comment's last words are a question: punctuation and markdown that close it aside. */
const ENDS_ASKING = /\?[\s"'»”)\]*_`]*$/;

/**
 * Is this comment a question for a person? One they must read that ends by asking, or one whose options a person has
 * to choose between (board actions alone, and a bare «ok?», are a delivery, not a question).
 */
export function commentAsksPerson(content: unknown, forPerson: unknown, options: unknown): boolean {
  if (typeof content !== "string") return false;
  if (listed(options)) return questionAsksHuman({ options }) && !isApprovalOnly({ question: content, options });
  return forPerson === true && ENDS_ASKING.test(content.trim());
}

/** The errors of an agent's comment: a question for a person carries the same fields as a delivery's. */
export function commentAskErrors(content: unknown, forPerson: unknown, sent: SentAskFields): AskError[] {
  return commentAsksPerson(content, forPerson, sent.options) ? askFieldErrors(sent, true) : [];
}

/** The refusal's words, one field after the other. */
export const askErrorText = (errors: readonly AskError[]): string => errors.map((e) => `${e.field}: ${e.reason}`).join(" ");

/** The value of `tasks.human_ask_fields`; null when there is nothing to keep. `by`: who wrote them. */
export function encodeAskFields(ask: string | null, sent: SentAskFields, by: string | null): string | null {
  if (!ask || !sentAnyAskField(sent)) return null;
  const line = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
  return JSON.stringify({
    ask,
    options: listed(sent.options) ? sent.options.map((o) => o.trim()) : undefined,
    short: line(sent.short),
    yes: line(sent.yes),
    kind: line(sent.kind) ?? "choice",
    topic: line(sent.topic),
    by: by ?? undefined,
  });
}

export interface KeptAskFields { options?: string[]; short?: string; yes?: string; kind?: AskKind; topic?: string; by?: string }

/** The fields of the question the card asks NOW (one of `asked`); null when they belong to another one. */
export function decodeAskFields(raw: unknown, ...asked: unknown[]): KeptAskFields | null {
  if (typeof raw !== "string") return null;
  try {
    const { ask, ...kept } = JSON.parse(raw) as { ask?: unknown } & KeptAskFields;
    return typeof ask === "string" && asked.includes(ask) ? kept : null;
  } catch { return null; }
}

/** The fields under their wire names, snake or camel. */
export function sentFromBody(body: any): SentAskFields { // allow-any: a JSON request body
  const read = (snake: string, camel: string): unknown => body?.[snake] ?? body?.[camel] ?? undefined;
  return { options: read("human_ask_options", "humanAskOptions") ?? body?.options, short: read("human_ask_short", "humanAskShort"), yes: read("human_ask_yes", "humanAskYes"), kind: read("human_ask_kind", "humanAskKind"), topic: read("human_ask_topic", "humanAskTopic") };
}

/** A comment's options are its own (`options`): the other fields go by the delivery's names. */
export function commentAskRefusal(body: any): string | null { // allow-any: a JSON request body
  const errors = commentAskErrors(body?.content, body?.forPerson, sentFromBody(body));
  return errors.length ? askErrorText(errors).replaceAll("human_ask_options", "options") : null;
}

/**
 * Keeps on the card how a comment's question is said, under the question itself. A card whose delivery asks something
 * else keeps its own.
 */
export function storeCommentAsk(db: Database, taskId: string, body: any, by: string): void { // allow-any: a JSON request body
  const sent = sentFromBody(body);
  if (!commentAsksPerson(body?.content, body?.forPerson, sent.options) || !sent.short) return;
  const ask = String(body.content).trim();
  db.prepare("UPDATE tasks SET human_ask_fields = ? WHERE id = ? AND (human_ask IS NULL OR human_ask = ?)").run(encodeAskFields(ask, sent, by), taskId, ask);
}

/**
 * What a write of `human_ask` does to the fields kept beside it: the ones it sends, else the kept ones when they are
 * of this very question (a comment's, taken over by the delivery), else none. Undefined: nothing to write, so a
 * schema without the column keeps working.
 */
export function nextAskFields(kept: unknown, ask: string | null, patch: AskAnswersPatch, by: string): string | null | undefined {
  const sent: SentAskFields = { options: patch.humanAskOptions, short: patch.humanAskShort, yes: patch.humanAskYes, kind: patch.humanAskKind, topic: patch.humanAskTopic };
  if (sentAnyAskField(sent)) return encodeAskFields(ask, sent, by);
  if (kept == null) return undefined;
  return decodeAskFields(kept, ask) ? (kept as string) : null;
}

/**
 * The fields a card read carries. Of its `human_ask`; with none, of the question its thread ends on (asked in a
 * comment while the agent works).
 */
export function askFieldsOfRow(raw: unknown, ask: unknown, thread: readonly PendingQuestionComment[] | undefined): AskAnswers {
  if (raw == null) return {};
  const pending = ask ? null : pendingQuestionComment(thread);
  const kept = decodeAskFields(raw, ...(ask ? [ask] : [pending && parseQuestionBlock(pending.content)?.question, thread?.at(-1)?.content.trim()]));
  if (!kept) return {};
  const { options, short, yes, kind, topic, by } = kept;
  return {
    ...(options ? { humanAskOptions: options } : {}), ...(short ? { humanAskShort: short } : {}), ...(yes ? { humanAskYes: yes } : {}),
    ...(kind ? { humanAskKind: kind } : {}), ...(topic ? { humanAskTopic: topic } : {}), ...(by ? { humanAskBy: by } : {}),
  };
}

export type AskFieldsWrite = { ok: true } | { ok: false; status: 400 | 409; code: "ask_incomplete" | "ask_changed"; error: string };

/**
 * THE DOOR FOR A CARD ALREADY OPEN: how its question is said, without moving it, waking its agent or answering it.
 * The caller sends `human_ask` as it read it: a question rewritten since is not filled in.
 */
export function writeAskFields(db: Database, taskId: string, body: any, by: string): AskFieldsWrite { // allow-any: a JSON request body
  const row = db.prepare("SELECT human_ask, human_ask_fields FROM tasks WHERE id = ?").get(taskId) as { human_ask: string | null; human_ask_fields: string | null } | null;
  const ask = row?.human_ask;
  if (!ask || ask !== (typeof body?.human_ask === "string" ? body.human_ask.trim() : "")) {
    return { ok: false, status: 409, code: "ask_changed", error: "send `human_ask` as the card asks it now: it asks something else, or nothing. Read it again." };
  }
  const sent = sentFromBody(body);
  // Over the kept ones: a field this call does not send stays as it was.
  const kept = decodeAskFields(row!.human_ask_fields, ask) ?? {};
  const kind = sent.kind ?? kept.kind;
  const choice = kind === undefined || kind === "choice";
  const merged: SentAskFields = {
    short: sent.short ?? kept.short,
    yes: choice ? sent.yes ?? kept.yes : sent.yes,
    options: kind === "news" ? sent.options : sent.options ?? kept.options,
    topic: sent.topic ?? kept.topic,
    kind,
  };
  const errors = askFieldErrors(merged, true);
  if (errors.length) return { ok: false, status: 400, code: "ask_incomplete", error: askErrorText(errors) };
  db.prepare("UPDATE tasks SET human_ask_fields = ? WHERE id = ?").run(encodeAskFields(ask, merged, by), taskId);
  return { ok: true };
}
