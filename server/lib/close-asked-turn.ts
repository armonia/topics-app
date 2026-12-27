/**
 * A CHAT ARCHIVED WITH A QUESTION ON SCREEN: the turn ends, the question stays.
 *
 * A turn parked on `ask_user_question` produces nothing until the person
 * answers, and the pooled host holding it ends only when it holds no turn
 * (`ai-bridge-pool.mjs`). Cancelling the ask was not enough: it handed the
 * model an error and let it go on, or, between two poll legs, was undone by the
 * next leg. So the turn is stopped through the abort route, which keeps the
 * question on its row (`askerGone`): an answer then reaches the model as the
 * next message (`lib/question-outlives-asker.ts`). Nothing answers for the person.
 */
import { decodeCol } from "../../shared/message-blob";
import type { AppContext, RouteHandler } from "../types";
import { releaseRoutedAsks } from "../services/board-ask-routing";
import { internalAbortRequest } from "./abort-cause";
import { recentActiveRows } from "./ask-answer-routing";
import { cancelAsk, hasPendingAsk } from "./ask-user-bridge";
import { openQuestionsOnRows } from "./question-outlives-asker";

export function closeAskedTurn(
  deps: { ctx: AppContext; abortRoute: RouteHandler },
  sessionKey: string,
  reason: string,
): void {
  if (!hasPendingAsk(sessionKey)) {
    cancelAsk(sessionKey, reason);
    return;
  }
  // Before the stop: a reply written on the card meanwhile must not go into a closing turn.
  releaseRoutedAsks(sessionKey);
  const stop = async () => {
    const req = internalAbortRequest(sessionKey, "superseded", { keepQuestions: true });
    await deps.abortRoute(req, new URL(req.url), "/api/chat/abort", "POST");
  };
  void stop()
    .catch((err: unknown) => console.warn(`[archive] could not stop the turn asking on ${sessionKey}:`, err))
    .finally(() => {
      // Still open: no stream to stop (a turn no route follows). Release the
      // wait as before, and mark the row so the answer goes as a message.
      if (!hasPendingAsk(sessionKey)) return;
      for (const { rowId, call } of openQuestionsOnRows(recentActiveRows(deps.ctx, sessionKey), decodeCol)) {
        deps.ctx.updateToolCallFields(sessionKey, call.id, { askerGone: true }, { rowId });
      }
      cancelAsk(sessionKey, reason);
    });
}
