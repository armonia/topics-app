/**
 * THE PERSON'S STOP ENDS THE QUESTIONS NOBODY IS ASKING ANY MORE.
 *
 * A question outlives the turn that asked it (`question-outlives-asker.ts`), so
 * after a sweep closed that turn the panel is still on screen, marked
 * `askerGone`. The composer keeps offering Stop while a question waits, but a
 * Stop with no live stream used to do nothing: the panel stayed clickable and
 * looked "still active" for good (card 12dfcb72). The Stop is the person's one
 * explicit cancel, so it closes those panels too, says so in plain words
 * (`askEnded: 'cancelled'`) and tells every screen, so nothing needs a reload.
 */
import type { AppContext } from "../types";
import { decodeCol } from "../../shared/message-blob";
import { recentActiveRows } from "./ask-answer-routing";
import { openQuestionsOnRows } from "./question-outlives-asker";

export function cancelOrphanedQuestions(ctx: AppContext, sessionKey: string, topicId: string | undefined): number {
  let open: ReturnType<typeof openQuestionsOnRows> = [];
  try { open = openQuestionsOnRows(recentActiveRows(ctx, sessionKey), decodeCol); } catch { return 0; }
  const endedAt = Date.now();
  let closed = 0;
  for (const { rowId, call } of open) {
    // A question whose asker may still be there is the live turn's: the normal Stop path ends it.
    if (call.askerGone !== true) continue;
    const error = "Cancelled: the person stopped the chat while the question was open";
    ctx.updateToolCallFields(sessionKey, call.id, { status: "error", askEnded: "cancelled", error, endedAt }, { rowId });
    ctx.broadcastToAll({
      type: "stream:tool_result", sessionKey, topicId, toolCallId: call.id,
      status: "error", error, endedAt, askEnded: "cancelled",
    });
    closed++;
  }
  return closed;
}
