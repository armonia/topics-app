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

/** What happened to one named card. */
export interface CardApprovalOutcome {
  taskId: string;
  outcome: "landing" | "held" | "not_found" | "not_in_review";
  /** Why the land is held, when it is. */
  reason?: string;
}

/** Writes the person's ok on the card and starts its land. Bound by the board routes at boot. */
export type ApproveCardAsPerson = (args: { taskId: string; content: string }) => Promise<CardApprovalOutcome>;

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
      for (const id of o.approve_task_ids) {
        if (typeof id !== "string" || !id.trim() || seen.has(id.trim())) continue;
        seen.add(id.trim());
        out.push({ taskId: id.trim(), question: q.question, label: o.label });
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
