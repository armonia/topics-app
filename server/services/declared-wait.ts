/**
 * WHAT A REPORT SAYS IT WAITS FOR IS WHAT THE PERSON SEES PINNED.
 *
 * A question lived in two places: the text of the agent's report and the strip
 * above the chat, and only the agent's diligence kept them equal. In 28 hours
 * 180 reports of ordinary chats said "waiting for your yes" with nothing pinned
 * (the person never saw the question), and pinned questions stayed up for hours
 * after the chat had moved on. So the end of every turn compares the two.
 *
 * - A decision line in the known form, "(…, to decide): <question>
 *   (recommended: yes)", is pinned by the server as it is, at no cost.
 * - That pin mirrors the report: a newer decision line, or a question the agent
 *   pins itself, takes its place; the turn that follows the person's own words
 *   and no longer declares it withdraws it. A machine's turn (a wake, a hook)
 *   that says nothing about it leaves it: silence there is not an answer.
 * - A wait written in any other form cannot be turned into a question by
 *   reading it: the agent is asked, once per turn end, to pin it.
 *
 * Not for a chat whose person is elsewhere: a card (its questions live on the
 * board), a sub-agent (its parent reads it), a channel chat (it is answered there).
 */
import type { Database } from "bun:sqlite";
import { decodeCol } from "../../shared/message-blob";
import type { OpenQuestion } from "../../shared/open-questions";
import { askOpenQuestion, closeOpenQuestion, listDeclaredQuestions, listOpenQuestions } from "./open-questions";

/** A report puts what it waits for at its end; further up it tells what happened. */
const TAIL_CHARS = 1500;

const DECISION_LINE = /\([^()\n]*\b(?:da decidere|to decide)\)[*_]*\s*:[*_]*\s*(\S.*)$/gim; // allow-italian: the form chats write
const RECOMMENDED = /[\s*_(]*\b(?:consigliat[ao]|recommended)\s*:\s*([^)\n]*)/i; // allow-italian: the form chats write
const YES_NO = /^(s[iì]|yes|no)(?!\p{L})[\s.,;:]*(.*)$/iu;
const WAITS = new RegExp(
  [
    String.raw`\baspett(?:a|o|ano|iamo) (?:il s[iì](?!\p{L})|(?:(?:il|la|un|una) )?tu[oa] (?:s[iì](?!\p{L})|ok|scelta|risposta|conferma|decisione|parere))`, // allow-italian: the words chats use
    String.raw`\b(?:waits?|waiting) for your (?:yes|ok|choice|answer|reply|decision|approval|go-ahead)\b`,
    String.raw`\bawaiting your (?:choice|answer|reply|decision|approval)\b`,
    String.raw`^[#*_\s]*(?:da decidere|to decide)[*_:\s]*$`, // allow-italian: the heading chats use
  ].join("|"),
  "imu",
);

export interface DeclaredDecision {
  question: string;
  options: OpenQuestion["options"];
}

const reportTail = (text: string): string => text.replace(/```[\s\S]*?(```|$)/g, "\n").slice(-TAIL_CHARS);

/** The decision line a report ends with, as a question with its options; null when there is none. */
export function declaredDecision(report: string): DeclaredDecision | null {
  const body = [...reportTail(report).matchAll(DECISION_LINE)].at(-1)?.[1];
  if (!body) return null;
  const pickMatch = RECOMMENDED.exec(body);
  const question = (pickMatch ? body.slice(0, pickMatch.index) : body).replace(/[\s*_(]+$/, "").trim();
  // Neither a question nor a pick: "to decide: nothing for you, I go on".
  if (!question || (!pickMatch && !question.includes("?"))) return null;
  const pick = pickMatch?.[1]?.replace(/[\s*_.]+$/, "").trim() ?? "";
  const yesNo = YES_NO.exec(pick);
  if (pick && !yesNo) return { question, options: [{ label: pick, recommended: true }] };
  const recommended = yesNo ? yesNo[1]!.toLowerCase() !== "no" : null;
  const why = yesNo?.[2]?.trim();
  const english = /\bto decide\)/i.test(report);
  const option = (label: string, mine: boolean) => ({ label, ...(mine ? { recommended: true, ...(why ? { description: why } : {}) } : {}) });
  return { question, options: [option(english ? "Yes" : "Sì", recommended === true), option("No", recommended === false)] };
}

/** True when the report ends saying it waits for the person's choice, in whatever form. */
export function declaresWait(report: string): boolean {
  return WAITS.test(reportTail(report).replace(/«[^»\n]*»|“[^”\n]*”|`[^`\n]*`/g, " "));
}

interface TurnReport {
  topicId: string;
  report: string;
  /** The turn answered the person's own words, not a machine's. */
  byPerson: boolean;
  startedAtMs: number;
}

/**
 * Makes the strip say what the report says. `changed`: the list must be
 * announced. `askAgent`: the report waits for the person and nothing is pinned.
 */
export function reconcileDeclaredWait(db: Database, turn: TurnReport): { changed: boolean; askAgent: boolean } {
  const { topicId, report } = turn;
  const declared = listDeclaredQuestions(db, topicId);
  const isDeclared = new Set(declared.map((q) => q.id));
  const askedNow = listOpenQuestions(db, topicId).some((q) => !isDeclared.has(q.id) && Date.parse(q.createdAt) >= turn.startedAtMs);
  const decision = askedNow ? null : declaredDecision(report);
  const waits = declaresWait(report);
  const stale = declared.filter((q) => (decision ? q.question !== decision.question : askedNow || (turn.byPerson && !waits)));
  for (const q of stale) closeOpenQuestion(db, topicId, q.id, "withdrawn");
  let changed = stale.length > 0;
  if (decision && stale.length === declared.length) {
    const before = listOpenQuestions(db, topicId).length;
    askOpenQuestion(db, { topicId, ...decision, declared: true });
    changed ||= listOpenQuestions(db, topicId).length > before;
  }
  return { changed, askAgent: waits && listOpenQuestions(db, topicId).length === 0 };
}

/** What the agent is told when its report waits for a choice that nobody can see. */
export const PIN_YOUR_QUESTION =
  "Your report says you are waiting for the person's choice, but no question is pinned in this chat, so they do not see one. " +
  "If the choice is really theirs, ask it now with ask_open_question: one call per decision, self-contained, with its options and your pick first. " +
  "If you wait for something else, or can decide it yourself, say so in one line. Do not write the report again.";

/** True when the turn that just ended was itself started by `PIN_YOUR_QUESTION`: once is enough. */
export function alreadyAskedToPin(db: Database, sessionKey: string): boolean {
  const row = db
    .query("SELECT content FROM messages WHERE session_key = ? AND role = 'user' ORDER BY sort_order DESC, rowid DESC LIMIT 1")
    .get(sessionKey) as { content: unknown } | null;
  return (decodeCol(row?.content as never) ?? "").includes(PIN_YOUR_QUESTION);
}
