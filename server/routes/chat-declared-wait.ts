import type { Database } from "bun:sqlite";
import { alreadyAskedToPin, reconcileDeclaredWait } from "../services/declared-wait";
import { listOpenQuestions } from "../services/open-questions";

/**
 * The turn-end step of OPENQ-14: pins or withdraws what the report says it
 * waits for, and answers whether the agent is to be asked to pin its own.
 */
export function pinWaitAtTurnEnd(
  turn: { db: Database; sessionKey: string; topicId: string; report: string; byPerson: boolean; startedAtMs: number },
  publish: (event: { type: "open-questions:updated"; topicId: string; questions: ReturnType<typeof listOpenQuestions> }) => void,
): boolean {
  const { db, sessionKey, topicId, report, byPerson, startedAtMs } = turn;
  try {
    const wait = reconcileDeclaredWait(db, { topicId, report, byPerson, startedAtMs });
    if (wait.changed) publish({ type: "open-questions:updated", topicId, questions: listOpenQuestions(db, topicId) });
    return wait.askAgent && !alreadyAskedToPin(db, sessionKey);
  } catch (err) {
    console.warn(`[open-questions] ${sessionKey}: the report's wait was not pinned:`, err);
    return false;
  }
}
