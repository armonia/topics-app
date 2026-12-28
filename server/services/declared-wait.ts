/**
 * A wait written in a report is pinned above its chat (OPENQ-14).
 *
 * Chats ended with "I am waiting for your yes" and nothing pinned: the question
 * sat in the text and scrolled away. At each turn end the report is compared with
 * the pinned questions. The twin of this file is `declared_wait.rs` in `native/`:
 * the two must read the same reports the same way.
 */
import type { Database } from "bun:sqlite";

import { channelKindOfIcon } from "../../shared/channel-origin";
import { decodeCol } from "../../shared/message-blob";
import { askOpenQuestion, closeOpenQuestion, listDeclaredQuestions, listOpenQuestions, type OpenQuestionOption } from "./open-questions";

/** What marks a decision line when the `decisionMarkers` setting is empty. */
export const DEFAULT_DECISION_MARKERS = ["da decidere", "to decide"]; // allow-italian: the form chats write
const MAX_MARKERS = 10;
const MAX_MARKER_CHARS = 60;

/** Only the end of a report says what it waits for. */
const TAIL_CHARS = 1500;
const RECOMMENDED = /[\s*_(]*\b(?:consigliat[ao]|recommended)\s*:\s*([^)\n]*)/i; // allow-italian: the form chats write
const YES_NO = /^(s[iì]|yes|no)(?!\p{L})[\s.,;:]*(.*)$/iu;
const WAITS = new RegExp(
  [
    String.raw`\baspett(?:a|o|ano|iamo) (?:il s[iì](?!\p{L})|(?:(?:il|la|un|una) )?tu[oa] (?:s[iì](?!\p{L})|ok|scelta|risposta|conferma|decisione|parere))`, // allow-italian: what reports write
    String.raw`\b(?:waits?|waiting) for your (?:yes|ok|choice|answer|reply|decision|approval|go-ahead)\b`,
    String.raw`\bawaiting your (?:choice|answer|reply|decision|approval)\b`,
    String.raw`^[#*_\s]*(?:da decidere|to decide)[*_:\s]*$`, // allow-italian: a heading of a report
  ].join("|"),
  "imu",
);

export const PIN_YOUR_QUESTION =
  "Your report says you are waiting for the person's choice, but no question is pinned in this chat, so they do not see one. " +
  "If the choice is really theirs, ask it now with ask_open_question: one call per decision, self-contained, with its class, " +
  "its options and your pick first. If you wait for something else, or can decide it yourself, say so in one line. " +
  "Do not write the report again.";

export interface DeclaredDecision {
  question: string;
  options: OpenQuestionOption[];
}

/** The `decisionMarkers` setting as a list: one marker per line, the default when empty. */
export function parseDecisionMarkers(raw: string | null | undefined): string[] {
  const listed = (raw ?? "")
    .split("\n")
    .map((line) => line.trim().slice(0, MAX_MARKER_CHARS))
    .filter(Boolean)
    .slice(0, MAX_MARKERS);
  return listed.length > 0 ? listed : DEFAULT_DECISION_MARKERS;
}

function readDecisionMarkers(db: Database): string[] {
  try {
    const row = db.query("SELECT decision_markers AS v FROM app_settings WHERE id = 1").get() as { v: string | null } | null;
    return parseDecisionMarkers(row?.v);
  } catch {
    return DEFAULT_DECISION_MARKERS; // a database without the settings table
  }
}

/** The end of the report, code blocks left out: what it quotes there is not what it says. */
function reportTail(text: string): string {
  return text.replace(/```[\s\S]*?(```|$)/g, "\n").slice(-TAIL_CHARS);
}

/** The last «(…, to decide): question (recommended: yes)» line of a report, or null. */
export function declaredDecision(report: string, markers: string[] = DEFAULT_DECISION_MARKERS): DeclaredDecision | null {
  const names = markers.map((m) => m.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const line = new RegExp(String.raw`\([^()\n]*(?<![\p{L}\p{N}])(?:${names})\)[*_]*\s*:[*_]*\s*(\S.*)$`, "gimu");
  const last = [...reportTail(report).matchAll(line)].at(-1);
  if (!last) return null;
  const body = last[1]!;
  const pickMatch = RECOMMENDED.exec(body);
  const question = (pickMatch ? body.slice(0, pickMatch.index) : body).replace(/[\s*_(]+$/, "").trim();
  // Without a pick or a question mark it is a sentence about a decision, not one.
  if (!question || (!pickMatch && !question.includes("?"))) return null;
  const pick = pickMatch?.[1]?.replace(/[\s*_.]+$/, "").trim() ?? "";
  const yesNo = YES_NO.exec(pick);
  if (pick && !yesNo) return { question, options: [{ label: pick, recommended: true }] };

  const recommended = yesNo ? yesNo[1]!.toLowerCase() !== "no" : null;
  const why = yesNo?.[2]?.trim();
  const english = /\b(?:recommended\s*:|to decide\))/i.test(last[0]);
  const option = (label: string, isPick: boolean): OpenQuestionOption => ({
    label,
    ...(isPick ? { recommended: true, ...(why ? { description: why } : {}) } : {}),
  });
  return { question, options: [option(english ? "Yes" : "Sì", recommended === true), option("No", recommended === false)] };
}

/** True when the report says it waits for the person, in any of the usual forms. */
export function declaresWait(report: string): boolean {
  // A quoted sentence is what somebody else wrote.
  return WAITS.test(reportTail(report).replace(/«[^»\n]*»|“[^”\n]*”|`[^`\n]*`/g, " "));
}

/** Two writings of one question: case, spacing and the final mark do not count. */
function sentenceKey(question: string): string {
  return question.toLowerCase().replace(/\s+/g, " ").replace(/[\s?.!:;,]+$/, "").trim();
}

function hasRow(db: Database, topicId: string, question: string, status?: "open" | "answered"): boolean {
  const rows = db
    .prepare("SELECT question, status FROM open_questions WHERE topic_id = ?")
    .all(topicId) as { question: string; status: string }[];
  const key = sentenceKey(question);
  return rows.some((r) => (!status || r.status === status) && sentenceKey(r.question) === key);
}

/**
 * Brings the pinned questions in line with the report that just ended a turn.
 * `askAgent` says the report waits and the person sees no question.
 */
export function reconcileDeclaredWait(
  db: Database,
  input: { topicId: string; report: string; byPerson: boolean; startedAtMs: number },
): { changed: boolean; askAgent: boolean } {
  const { topicId, report, byPerson, startedAtMs } = input;
  const declared = listDeclaredQuestions(db, topicId);
  const declaredIds = new Set(declared.map((q) => q.id));
  // A question the agent pinned in this very turn is its own wording of the wait.
  const askedNow = listOpenQuestions(db, topicId).some((q) => !declaredIds.has(q.id) && Date.parse(q.createdAt) >= startedAtMs);
  const written = askedNow ? null : declaredDecision(report, readDecisionMarkers(db));
  // Answered once is answered: a report that repeats the line does not ask again.
  const answered = written !== null && hasRow(db, topicId, written.question, "answered");
  const decision = answered ? null : written;
  const waits = declaresWait(report);

  const stale = declared.filter((q) =>
    decision ? sentenceKey(q.question) !== sentenceKey(decision.question) : askedNow || (byPerson && !waits),
  );
  for (const q of stale) closeOpenQuestion(db, topicId, q.id, "withdrawn");
  let changed = stale.length > 0;

  // The same sentence already open, the agent's or ours, stays as it is.
  if (decision && !hasRow(db, topicId, decision.question, "open")) {
    askOpenQuestion(db, { topicId, ...decision, class: "decision", declared: true });
    changed = true;
  }
  return { changed, askAgent: waits && !answered && listOpenQuestions(db, topicId).length === 0 };
}

/** True when the turn that just ended was already the answer to our request. */
export function alreadyAskedToPin(db: Database, sessionKey: string): boolean {
  const row = db
    .query("SELECT content FROM messages WHERE session_key = ? AND role = 'user' ORDER BY sort_order DESC, rowid DESC LIMIT 1")
    .get(sessionKey) as { content: unknown } | null;
  return String(decodeCol(row?.content as never) ?? "").includes(PIN_YOUR_QUESTION);
}

/** How far back a restart looks for a report whose turn end never ran. */
const MISSED_WINDOW_MS = 48 * 60 * 60 * 1000;

/** True when this chat belongs to a card or to a sub-agent: its wait is told elsewhere. */
function belongsElsewhere(db: Database, topicId: string, sessionKey: string): boolean {
  const found = (sql: string, value: string) => {
    try {
      return db.query(sql).get(value) != null;
    } catch {
      return false; // a database without that table has no such chat
    }
  };
  return (
    found("SELECT 1 FROM tasks WHERE assigned_topic_id = ?", topicId) ||
    found("SELECT 1 FROM subagents WHERE session_key = ?", sessionKey)
  );
}

/**
 * At boot: pins the decision line of a chat whose report was saved and whose
 * turn end a restart cut off. A sentence that ever had a row is left alone, so
 * an answered or withdrawn question does not come back. Returns the chats changed.
 */
export function pinMissedWaits(db: Database, now = Date.now()): string[] {
  const markers = readDecisionMarkers(db);
  const topics = db
    .prepare("SELECT id, session_key, icon FROM topics WHERE archived = 0")
    .all() as { id: string; session_key: string; icon: string | null }[];
  const lastMessage = db.query(
    "SELECT role, content, partial, timestamp FROM messages WHERE session_key = ? ORDER BY sort_order DESC, rowid DESC LIMIT 1",
  );
  const changed: string[] = [];
  for (const topic of topics) {
    if (channelKindOfIcon(topic.icon ?? undefined)) continue;
    const last = lastMessage.get(topic.session_key) as
      | { role: string; content: unknown; partial: number | null; timestamp: string }
      | null;
    if (!last || last.role !== "assistant" || last.partial) continue;
    if (!(now - Date.parse(last.timestamp) <= MISSED_WINDOW_MS)) continue;
    const decision = declaredDecision(String(decodeCol(last.content as never) ?? ""), markers);
    if (!decision || hasRow(db, topic.id, decision.question) || belongsElsewhere(db, topic.id, topic.session_key)) continue;
    askOpenQuestion(db, { topicId: topic.id, ...decision, class: "decision", declared: true });
    changed.push(topic.id);
  }
  return changed;
}
