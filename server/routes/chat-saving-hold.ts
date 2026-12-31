/**
 * Wires the saving-phase hold (`services/saving-hold.ts`) to the real chat
 * storage and broadcasts. Kept out of `chat.ts`, which only asks the one
 * question at its door and passes in how a held body is sent again.
 */
import { instanceEntryPath, SAVING_HOLDS } from "../../scripts/lib/instance-files";
import type { AppContext, ToolCall } from "../types";
import { createSavingHold, setSavingHold, type SavingHold } from "../services/saving-hold";

export function wireSavingHold(
  ctx: Pick<AppContext, "STATE_DIR" | "getTopicBySessionKey" | "appendLocalMessage" | "updateToolCallFields" | "broadcastToAll">,
  resend: (sessionKey: string, payload: string) => Promise<unknown>,
): SavingHold | null {
  // A context without a state directory (a bare unit test) has nowhere to keep a hold: no brake.
  if (!ctx.STATE_DIR) return null;
  const { getTopicBySessionKey, appendLocalMessage, updateToolCallFields, broadcastToAll } = ctx;
  const hold = createSavingHold({
    file: instanceEntryPath(SAVING_HOLDS, { stateDir: ctx.STATE_DIR }),
    folderOf: (sessionKey) => getTopicBySessionKey(sessionKey)?.projectPath ?? null,
    storeUserRow: (sessionKey, text, clientMessageId, author) => {
      try {
        const stored = appendLocalMessage(
          sessionKey, "user", text, author as Parameters<typeof appendLocalMessage>[3], undefined, clientMessageId ?? undefined,
        );
        const topic = getTopicBySessionKey(sessionKey);
        if (topic) {
          broadcastToAll({
            type: "message:new", topicId: topic.id, sessionKey, role: "user",
            messageId: stored.id, content: text, preview: text.slice(0, 100),
            ...(clientMessageId ? { clientMessageId } : {}),
          });
        }
        return stored.id;
      } catch (err) {
        console.warn(`[saving-hold] row not stored, message passes: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      }
    },
    paintPanel: (sessionKey, call: ToolCall) => {
      try {
        const blocks = [{ kind: "tool" as const, toolCall: call }];
        // The row needs a line of text: the client drops a `message:new` with an empty body.
        const content = "Messaggio in attesa: fase risparmio.";
        const stored = appendLocalMessage(sessionKey, "assistant", content, undefined, blocks as never);
        const topic = getTopicBySessionKey(sessionKey);
        if (topic) {
          broadcastToAll({
            type: "message:new", topicId: topic.id, sessionKey, role: "assistant",
            messageId: stored.id, content, preview: content, blocks,
          });
        }
        return stored.id;
      } catch (err) {
        console.warn(`[saving-hold] panel not painted, message passes: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      }
    },
    settlePanel: (sessionKey, panel, answer) => {
      try {
        const userResponse = { kind: "questions" as const, answers: { [panel.question ?? ""]: answer }, submittedAt: new Date().toISOString() };
        if (panel.rowId) updateToolCallFields(sessionKey, panel.toolCallId, { status: "success", userResponse }, { rowId: panel.rowId });
        broadcastToAll({
          type: "stream:tool_update", sessionKey, topicId: getTopicBySessionKey(sessionKey)?.id,
          toolCallId: panel.toolCallId, status: "success", userResponse,
        });
      } catch (err) {
        console.warn(`[saving-hold] panel not settled: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    resend,
  });
  setSavingHold(hold);
  return hold;
}
