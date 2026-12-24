/**
 * THE CARD'S OWN CEILING: launches and money, counted over the whole life of the card.
 *
 * `dispatch_attempts` counts only consecutive empty turns: a declared wait refunds it, a
 * delivery or a reopening resets it. That is right for what it guards (a turn that dies),
 * and it is why nothing stopped cards that cycled through deliveries refused by the gates,
 * self-declared waits and daily reopenings: 25 to 55 launches each, one at $117, over 60
 * days on topics-app. Every launch writes one `task_attempts` row, so the rows are the
 * honest count; `agent_cost_cents` is the honest spend.
 *
 * Past either ceiling the card is not launched again: it goes to review with a question
 * only a person answers. Putting it back in todo grants one more full budget, because
 * every stop leaves a note in the thread and the ceiling is multiplied by the stops + 1.
 */
import { spendWords } from "../../shared/usage-amount";
import type { Task, TaskService } from "./tasks";
import { quietly } from "./task-dispatcher-spend-cap";
import type { TaskAttemptStore } from "./task-attempts";

export const DEFAULT_CARD_ATTEMPT_CAP = 8;
/** Opening words of the thread note left by every stop: the count of stops is read from them. */
export const CARD_CAP_NOTE_PREFIX = "Tetto della card:"; // allow-italian: user-facing board comment

/** `TOPICS_CARD_ATTEMPT_CAP`: launches per card before a person is asked; `0` switches it off. */
export function cardAttemptCap(env: Record<string, string | undefined> = process.env): number {
  const raw = env.TOPICS_CARD_ATTEMPT_CAP;
  if (raw == null || raw.trim() === "") return DEFAULT_CARD_ATTEMPT_CAP;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_CARD_ATTEMPT_CAP;
}

/** `TOPICS_CARD_COST_CAP_USD`: dollars per card before a person is asked; empty or `0` = off. */
export function cardCostCapCents(env: Record<string, string | undefined> = process.env): number | null {
  const raw = env.TOPICS_CARD_COST_CAP_USD;
  if (raw == null || raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : null;
}

export interface CardCapInput {
  attempts: number;
  costCents: number;
  /** Stops already written in the thread: each one is a budget a person renewed. */
  priorStops: number;
  lastCause: string | null;
  attemptCap: number;
  costCapCents: number | null;
  /** The card's tokens and the measured rate: the words come in quota, or in tokens without a rate. */
  tokens?: number | null;
  pointsPerUsd?: number | null;
}

/** The one-line question when the card is over a ceiling, null when it may run. */
export function cardCapQuestion(i: CardCapInput): string | null {
  const budgets = i.priorStops + 1;
  const overAttempts = i.attemptCap > 0 && i.attempts >= i.attemptCap * budgets;
  const overCost = i.costCapCents != null && i.costCents >= i.costCapCents * budgets;
  if (!overAttempts && !overCost) return null;
  const cause = (i.lastCause ?? "").split("\n").map((l) => l.trim()).find(Boolean)?.slice(0, 160) ?? "non scritta"; // allow-italian: user-facing board comment
  const { spent, cap } = spendWords({ spentCents: i.costCents, capCents: i.costCapCents ?? 0, tokens: i.tokens, pointsPerUsd: i.pointsPerUsd }, "it");
  const grant = [
    i.attemptCap > 0 ? `${i.attemptCap} tentativi` : null, // allow-italian: user-facing board comment
    i.costCapCents != null ? cap ?? "un altro tetto di consumo" : null, // allow-italian: user-facing board comment
  ].filter(Boolean).join(" o ");
  return `${CARD_CAP_NOTE_PREFIX} ${i.attempts} tentativi, ${spent ? `${spent} consumati, ` : ""}ultima causa: ${cause}. ` + // allow-italian: user-facing board comment
    `Non riparte da sola: rimettila in Todo per altri ${grant}, oppure chiudila.`; // allow-italian: user-facing board comment
}

export interface CardCapDeps {
  svc: TaskService;
  attempts?: TaskAttemptStore;
  broadcast: (event: { type: "task:updated"; projectId: string; task: Task }) => void;
  log: (msg: string, err?: unknown) => void;
  pointsPerUsd?: () => number | null;
  env?: Record<string, string | undefined>;
}

/**
 * Stops the ready cards that are over their ceiling and returns their ids, so the
 * pass leaves them out of the claim. Best-effort per card: a read that fails lets
 * the card run, as before this ceiling existed.
 */
export function stopCardsOverCap(deps: CardCapDeps, ready: Task[]): Set<string> {
  const stopped = new Set<string>();
  const attemptCap = cardAttemptCap(deps.env);
  const costCapCents = cardCostCapCents(deps.env);
  if (!deps.attempts || (attemptCap === 0 && costCapCents == null)) return stopped;
  for (const t of ready) {
    try {
      const rows = deps.attempts.list(t.id);
      const costCents = t.agentCostCents ?? 0;
      // Cheap gate first: the thread is read only for a card already past one budget.
      if ((attemptCap === 0 || rows.length < attemptCap) && (costCapCents == null || costCents < costCapCents)) continue;
      const comments = deps.svc.get(t.id, { projectId: t.projectId })?.comments ?? [];
      const priorStops = comments.filter((c) => c.author === "system" && c.content.startsWith(CARD_CAP_NOTE_PREFIX)).length;
      const last = rows[rows.length - 1];
      const question = cardCapQuestion({
        attempts: rows.length, costCents, priorStops, attemptCap, costCapCents,
        tokens: t.agentTokens, pointsPerUsd: quietly(deps.pointsPerUsd),
        lastCause: t.dispatchError || last?.error || last?.summary || null,
      });
      if (!question) continue;
      deps.svc.addComment({ taskId: t.id, author: "system", kind: "service", content: question });
      const asked = deps.svc.update({
        taskId: t.id, actor: "human", by: "system", projectId: t.projectId,
        patch: { status: "review", humanAsk: question, humanAskClass: "decision" },
        statusReason: "tetto della card raggiunto", // allow-italian: user-facing status reason
      });
      deps.broadcast({ type: "task:updated", projectId: t.projectId, task: asked });
      stopped.add(t.id);
    } catch (err) { deps.log(`card ceiling not applied to ${t.id}`, err); }
  }
  return stopped;
}
