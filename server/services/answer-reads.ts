/**
 * WHAT AN AGENT READ OF ITS CARD (KANBAN-ASK-WORKING-01).
 *
 * An answer given while the agent works waits for the end of the turn. When the agent has read it on the card meanwhile,
 * sending it again would open a turn with nothing to do. The proof is a tool's result stored in its own chat, which
 * survives a restart: `get_task`, or the refusal of a delivery, that lists the answers it does not reply to.
 */
import type { StoredMessage } from "../types";
import { answersReadIn, type OwedAnswer, type OwedMessage } from "../../shared/open-questions";
import type { TurnEndInfo } from "../providers/stop-reason";
import type { TaskService } from "./tasks-service-types";

export interface CardReads {
  /** What the agent of this session was handed of its card lately (`taskReadsOf`). Absent (tests/degraded): nothing counts as read. */
  getTaskReads?: (sessionKey: string) => string[];
}

const SHOWS_ANSWERS: Record<string, RegExp> = { success: /(^|_)get_task$/, error: /(^|_)update_task$/ };

/** Messages of the chat looked at, from the last: a turn is one or a few. */
export const READ_TAIL_MESSAGES = 20;

/** The results of these messages that show the card's answers to its agent: `get_task` that went well, `update_task` refused. */
export function taskReadsOf(messages: readonly Pick<StoredMessage, "role" | "blocks">[]): string[] {
  const reads: string[] = [];
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    for (const b of m.blocks ?? []) {
      if (b.kind !== "tool" || !SHOWS_ANSWERS[b.toolCall.status ?? ""]?.test(b.toolCall.name)) continue;
      const detail = b.toolCall.detail as { result?: unknown } | undefined;
      const text = detail?.result || b.toolCall.result || b.toolCall.error;
      if (typeof text === "string" && text) reads.push(text);
    }
  }
  return reads;
}

/**
 * The answers still owed when a turn ends. The ones its agent read are marked delivered, each by itself. Only a turn the
 * agent closed counts: after a cut or an error the agent is started again anyway, and the answer goes with that start.
 */
export function owedAtTurnEnd(
  svc: Pick<TaskService, "owedAnswers" | "answersHandedOver">,
  taskId: string,
  end: TurnEndInfo | undefined,
  readsOf: (() => string[]) | null,
  read: (answers: OwedAnswer[], card: ReturnType<TaskService["answersHandedOver"]>) => void,
): OwedMessage | null {
  const owed = svc.owedAnswers(taskId);
  if (!owed || end?.end !== "end_turn" || !readsOf) return owed;
  let known: OwedAnswer[] = [];
  try { known = answersReadIn(owed.answers, readsOf()); } catch { /* a chat that cannot be read proves nothing */ }
  if (known.length === 0) return owed;
  read(known, svc.answersHandedOver(taskId, known));
  return svc.owedAnswers(taskId);
}
