/** The row of a message that waited for its chat (`lib/waiting-messages.ts`). */
import { userRowMarks } from "../lib/user-row-marks";
import { waitingCarried } from "../lib/turn-steer";
import type { WaitingMessage } from "../lib/waiting-messages";
import type { IdempotencyCache } from "../lib/idempotency-cache";
import type { AppContext, Topic } from "../types";

export function storeWaiting(
  ctx: AppContext,
  takenKeys: IdempotencyCache,
  bumpTopicActivity: (topic: Topic) => void,
  sessionKey: string,
  topic: Topic | null | undefined,
  waiting: WaitingMessage,
): { rowId: string; content: string } | null {
  const b = waiting.body;
  const marks = userRowMarks({
    goalNudge: b.goalNudge, hookNudge: b.hookNudge, hookAsker: b.hookAsker, toolBudgetResume: b.toolBudgetResume,
    dispatched: b.dispatched === true, commentIds: b.dispatchedFor, processExit: b.processExit,
    subagentResults: b.subagentResults, subagentResultsShown: b.subagentResultsShown, cardOutcome: b.cardOutcome,
    route: waiting.sender.route, cards: waiting.sender.cards, byPerson: waiting.sender.byPerson,
  } as never);
  let stored: ReturnType<AppContext["appendLocalMessage"]>;
  try {
    stored = ctx.appendLocalMessage(sessionKey, "user", waiting.text, (waiting.author ?? undefined) as never, marks, waiting.key);
  } catch (err) {
    console.warn(`[chat] ${sessionKey}: a waiting message was not stored: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  takenKeys.remember(`${sessionKey} ${waiting.key}`, stored.id);
  waitingCarried(sessionKey, waiting.id, stored.id);
  if (topic) {
    ctx.broadcastToAll({
      type: "message:new", topicId: topic.id, sessionKey, role: "user",
      messageId: stored.id, content: waiting.text, preview: waiting.text.slice(0, 100),
      ...(stored.blocks?.length ? { blocks: stored.blocks } : {}),
      clientMessageId: waiting.key,
    });
    bumpTopicActivity(topic);
  }
  return { rowId: stored.id, content: waiting.text };
}
