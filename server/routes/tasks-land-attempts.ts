/**
 * Whether a card's turn is live, read from its attempts and its session's stream,
 * and the closing of the attempts a finished turn left `running` (orphans).
 */
import { isAgentWorking } from "../../shared/board";
import type { TaskAttempt } from "../services/task-attempts";
import type { TasksCore } from "./tasks-scope";

export function createAttemptLiveness(core: Pick<TasksCore, "opts" | "svc" | "attempts">) {
  const { opts, svc, attempts } = core;

  /** The `running` attempts of a card; none when the table is missing (degraded host). */
  function runningAttempts(taskId: string): TaskAttempt[] {
    try { return attempts.list(taskId).filter((a) => a.state === "running"); }
    catch { return []; }
  }

  /** The session key of an attempt: its own topic, else the card's (attempt 1 is the card's topic). */
  function attemptSessionKey(a: TaskAttempt, assignedTopicId: string | null): string | null {
    const topic = a.topicId ?? assignedTopicId;
    return topic ? "topic:" + topic.slice(0, 8) : null;
  }

  /**
   * Whether a `running` attempt really has a turn in progress. The row's state
   * alone is NOT proof: a row left `running` after its turn ended (cards
   * 4cc0e199 and 0e3bf737, 18/12) held approved cards out of the CI phase for
   * hours. The session's stream is asked; only a host that cannot answer
   * (`hasLiveTurn` not wired) falls back to the row.
   */
  function attemptTurnIsLive(a: TaskAttempt, assignedTopicId: string | null): boolean {
    if (!opts?.hasLiveTurn) return true;
    const key = attemptSessionKey(a, assignedTopicId);
    return !!key && opts.hasLiveTurn(key) === true;
  }

  /**
   * A live turn exists if the card declares an agent at work, has a `running`
   * attempt whose session has a turn in progress, or its topic has an open
   * stream right now. `assignedTopicId` alone is NOT enough: the topic stays
   * bound to the card forever, even one closed months ago (card 47b63de2). The
   * stream has to be asked, because after a land `dispatch_state` is already
   * cleared and the process still runs.
   */
  function cardTurnIsLive(
    t: { id: string; assignedTopicId: string | null; dispatchState: string | null },
    running: TaskAttempt[] = runningAttempts(t.id),
  ): boolean {
    const streamLive = !!t.assignedTopicId && opts?.hasLiveTurn?.("topic:" + t.assignedTopicId.slice(0, 8)) === true;
    return isAgentWorking(t.dispatchState) || streamLive || running.some((a) => attemptTurnIsLive(a, t.assignedTopicId));
  }

  /**
   * A delivery entered review: the card's `running` attempts whose session has
   * no turn in progress are orphans, closed with an outcome and an end time.
   * One with a live turn is left to its own turn end, which writes the real
   * outcome (and closing it early would sweep its worktree under the agent).
   */
  function closeOrphanAttempts(taskId: string): number {
    const t = svc.get(taskId)?.task;
    if (!t || t.status !== "review" || !t.deliveryCommit) return 0;
    let closed = 0;
    for (const a of runningAttempts(taskId)) {
      if (!opts?.hasLiveTurn || attemptTurnIsLive(a, t.assignedTopicId)) continue;
      try {
        attempts.finish(a.id, { state: "delivered", commit: t.deliveryCommit, error: "closed on delivery: the session had no turn in progress" });
        closed++;
      } catch { /* best-effort: the live check above already ignores the row */ }
    }
    return closed;
  }

  return { runningAttempts, cardTurnIsLive, closeOrphanAttempts };
}
