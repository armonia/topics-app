/**
 * A person's answer in a chat that approves named board cards (card 0f97cbaa).
 *
 * An `ask_user_question` option may carry `approve_task_ids`: the cards that picking it approves.
 * When a PERSON answers the panel (the tool-response route signs the request, an agent's
 * credential never counts), each picked option's cards get a comment signed by that person,
 * quoting the question and the chat, and go to the land the same way a plain "ok" written on the
 * card does. The agent only names the cards; the approval is the person's click, so an agent
 * cannot produce it on its own.
 */
import type { ApprovableCardView } from "../../shared/types";

/** What happened to one named card. */
export interface CardApprovalOutcome {
  taskId: string;
  outcome: "landing" | "held" | "not_found" | "not_in_review" | "other_project";
  /** Why the land is held, when it is. */
  reason?: string;
}

/**
 * Whether a card named on an option can be approved from THIS chat (card be52a064): it exists, it is
 * in review, and it sits on the board of the chat that asked. The panel shows it under the option
 * before the click, and the answer writes an ok only on the cards that pass it. The title travels
 * only for a card of the chat's own board: a card of another board stays unnamed.
 */
export type ApprovableCard = ApprovableCardView;

/**
 * Writes the person's ok on the card and starts its land. Bound by the board routes at boot.
 * `sessionKey` is the chat that asked: a card outside that chat's board is refused, nothing written.
 */
export type ApproveCardAsPerson = (args: { taskId: string; content: string; sessionKey: string }) => Promise<CardApprovalOutcome>;

/** The verdict on each card id, for the chat `sessionKey`. Bound by the board routes at boot. */
export type ApprovableCardsFor = (sessionKey: string, taskIds: string[]) => ApprovableCard[];

/** At most this many cards per option: a longer list is no longer something a person reads. */
export const MAX_APPROVE_TASK_IDS = 20;

/** The card ids an option names: trimmed strings, each once, at most `MAX_APPROVE_TASK_IDS`. */
export function cleanApproveTaskIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const id of raw) {
    if (typeof id !== "string") continue;
    const t = id.trim();
    if (t && !out.includes(t)) out.push(t);
  }
  return out.slice(0, MAX_APPROVE_TASK_IDS);
}

/** One card an answer approves, with the words that approved it. */
export interface ChatApproval {
  taskId: string;
  question: string;
  label: string;
}

interface AskOption { label?: unknown; approve_task_ids?: unknown }
interface AskQuestion { question?: unknown; options?: unknown }

function parseArgs(args: unknown): { questions?: unknown } | null {
  if (typeof args === "string") {
    try { return JSON.parse(args) as { questions?: unknown }; } catch { return null; }
  }
  return args && typeof args === "object" ? (args as { questions?: unknown }) : null;
}

/** True when the answer to a question picked this label. Multiple picks travel joined with ", ". */
function picked(answer: string, label: string): boolean {
  return answer === label || `, ${answer}, `.includes(`, ${label}, `);
}

/**
 * The cards the answer approves: for every question, the options the person picked that carry
 * `approve_task_ids`. Free text ("Other") never approves anything, because no option names cards
 * for it. Each card once, with the first option that named it.
 */
export function approvalsInAnswer(args: unknown, answers: Record<string, unknown>): ChatApproval[] {
  const questions = parseArgs(args)?.questions;
  if (!Array.isArray(questions)) return [];
  const seen = new Set<string>();
  const out: ChatApproval[] = [];
  for (const q of questions as AskQuestion[]) {
    if (typeof q?.question !== "string" || !Array.isArray(q.options)) continue;
    const answer = answers[q.question];
    if (typeof answer !== "string" || !answer) continue;
    for (const o of q.options as AskOption[]) {
      if (typeof o?.label !== "string" || !Array.isArray(o.approve_task_ids) || !picked(answer, o.label)) continue;
      for (const id of cleanApproveTaskIds(o.approve_task_ids)) {
        if (seen.has(id)) continue;
        seen.add(id);
        out.push({ taskId: id, question: q.question, label: o.label });
      }
    }
  }
  return out;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The comment written on the card, in the person's name. */
export function approvalComment(a: ChatApproval, chatTitle: string | null | undefined): string {
  const where = chatTitle ? ` nella chat «${clip(chatTitle, 80)}»` : " in chat"; // allow-italian: line shown on the board
  return `Ok a vista dato${where}: alla domanda «${clip(a.question, 200)}» ha risposto «${clip(a.label, 120)}».`; // allow-italian: line shown on the board
}
