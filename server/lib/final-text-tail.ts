/**
 * THE FINAL ANSWER THE PROVIDER REPORTS AT THE END, AND WHAT OF IT THE ROW LACKS.
 *
 * A provider hands the turn's text over twice: as it streams (`onTextDelta`,
 * which is what grows the row) and again at the end, in the `onDone` message
 * (`ProviderDoneMessage.result`). The route read only `text` and `content` off
 * that message, fields no current provider fills, and the native runtime puts
 * its final text in `result`: so a final text the stream did not carry was
 * lost with no trace. On 18/12 (card b0fb391e) three answers in one chat were
 * rows of reasoning and tool calls with an empty `content`, after a final text
 * the model had written.
 *
 * `result` is not the same thing everywhere. On the native runtime it is the
 * LAST round's prose, not the turn's; on the CLI it is the last message; on
 * Codex the whole text, trimmed. So it is never written over the row: only the
 * part the row does not already have is appended, and only when where it goes
 * is certain. When it is not, nothing is added: a missing tail is a loss the
 * row already had, a duplicated answer would be a new one.
 */
import type { ContentBlock } from "../types";

/** The text the timeline holds after its last tool call: the final round's prose so far. */
function trailingText(blocks: readonly ContentBlock[]): string {
  let text = "";
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i]!;
    if (b.kind === "tool") break;
    if (b.kind === "text") text = b.text + text;
  }
  return text;
}

/**
 * The part of `finalText` the turn's `content` and timeline are missing, or ""
 * when they already have it or where it belongs cannot be told.
 */
export function missingFinalText(content: string, blocks: readonly ContentBlock[], finalText: string | null | undefined): string {
  if (!finalText || !finalText.trim()) return "";
  // A provider whose final text is the whole answer: the row has its start.
  if (finalText.startsWith(content) && finalText.length > content.length) return finalText.slice(content.length);
  if (content.includes(finalText.trim())) return "";
  const tail = trailingText(blocks);
  // The final round's prose: the row has its start, or none of it.
  if (!tail.trim()) return finalText;
  if (finalText.startsWith(tail)) return finalText.slice(tail.length);
  return "";
}

/**
 * The final text a provider's end message carries in `result`, for the one
 * provider where that field is this turn's own last prose: the native runtime.
 * On the CLI the `result` of a replayed or woken turn belongs to ANOTHER turn
 * (a background command's wake answers after the row's turn ended), and
 * writing it on the row would put a stranger's answer under the person's.
 */
export function nativeResultText(providerName: string | undefined, message: { result?: unknown } | null | undefined): string | null {
  if (providerName !== "topics") return null;
  return typeof message?.result === "string" ? message.result : null;
}
