/**
 * What happens to the blocks of a round once the stream has been read: the
 * message shapes, the text they carry, what goes back to the API, how the round
 * ended and what it cost. Moved out of `agent-loop.ts`, behaviour unchanged.
 */
import type { ToolResult } from "./tools";
import type { ProviderUsage } from "../types";
import type { TurnEndInfo } from "../stop-reason";
import { clipToolResult, RESULT_HEAD_CHARS, RESULT_TAIL_CHARS } from "./compaction";
import { normalizeImage } from "./image-normalize";

export interface Block {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  content?: unknown;
  tool_use_id?: string;
  is_error?: boolean;
  thinking?: string;
  /** The thinking signature: it arrives in pieces through `signature_delta`,
   *  and without it the block cannot be sent back. */
  signature?: string;
  /** The arguments arrived truncated (the round was cut while the model was
   *  writing them) and `input` is a fallback empty object, not the call the model
   *  meant to make. Whoever reads this block must NOT treat it as a successful
   *  call. */
  inputTruncated?: boolean;
  /** The body of a `redacted_thinking`, which the API sends back encrypted. */
  data?: string;
  /** The tool a `tool_reference` loads (`tool-deferral.ts`). */
  tool_name?: string;
}

export interface AgentMessage {
  role: "user" | "assistant";
  content: string | Block[];
}

/**
 * WHY THE API STOPPED, IN ITS OWN WORDS.
 *
 * `message_delta` can carry a `stop_details` next to the `stop_reason`, and on
 * a `refusal` it is the only place the reason exists: the body has zero
 * content blocks and zero output tokens. Measured on 2026-09-08, topic:06519a5d:
 * «This request was blocked as it seems to violate Anthropic's Terms of
 * Service restrictions on reverse engineering or duplicating model outputs.»
 * That sentence arrived on the wire, was parsed, and was thrown away, and what
 * the person saw instead was «Nessuna risposta» six turns in a row. allow-italian: quotes the notice the route writes
 */
export interface StopDetails {
  type?: string;
  category?: string;
  explanation?: string;
}

/** The token counts of one round, or the sum of them for a turn. */
export interface RoundUsage { input: number; output: number; cacheRead: number; cacheWrite: number; cacheWrite1h: number }

export function currentText(blocks: Block[]): string {
  return blocks.filter((b) => b?.type === "text").map((b) => b.text ?? "").join("");
}

/**
 * Removes the cache breakpoints left by earlier rounds.
 *
 * One stays, the one `applyPromptCache` puts back on the last message: the
 * cached prefix is everything before it anyway, so nothing is lost in
 * savings and the request stays under the cap of four.
 */
export function stripMessageCacheMarks(messages: AgentMessage[]): void {
  for (const m of messages) {
    if (typeof m.content === "string") continue;
    for (const b of m.content) {
      if (b && typeof b === "object" && "cache_control" in b) {
        delete (b as Record<string, unknown>).cache_control;
      }
    }
  }
}

/**
 * The loop's own tally, in the shape every consumer downstream already speaks.
 *
 * `inputTokens` IS THE WHOLE PROMPT, cache included, and that is the contract
 * of the column it ends up in.
 *
 * The API reports `input_tokens` as the FRESH share only: cache reads and cache
 * writes are counted apart. Handing that number over as-is looks harmless and
 * is not, because `messages.usage_prompt_tokens` means the opposite everywhere
 * else in this repo (see `partsFromMessage` in shared/token-cost.ts, which
 * SUBTRACTS the cache read from it, and the note on top of profile-stats.ts).
 * Measured on the live database: 1448 rows out of 1448 written by the CLI
 * runtime satisfy `usage_prompt_tokens >= cache_read_tokens`, against 0 out of
 * 6 written by this one. On a real turn it was 14 instead of 234564, so the
 * billable share came out as `max(0, 14 - 230541)` = zero and the whole turn
 * vanished from the profile and the person stats.
 *
 * The price was never wrong: `splitPromptTokens` rebuilds the fresh share by
 * subtracting the cache columns, which are reported separately and correctly.
 * Only this column was, and only for this runtime.
 *
 * `cacheCreation1h` is a SUBSET of `cacheCreation`, not an addend: it is the
 * share written with a one-hour TTL, which costs 2x a fresh token instead of
 * 1.25x. Adding them would bill that share twice. `cacheWrite1h` is therefore
 * NOT summed into the total below either, for the same reason.
 */
export function toProviderUsage(
  total: RoundUsage,
): Required<Pick<ProviderUsage, "inputTokens" | "outputTokens" | "cacheRead" | "cacheCreation" | "cacheCreation1h">> {
  return {
    inputTokens: total.input + total.cacheRead + total.cacheWrite,
    outputTokens: total.output,
    cacheRead: total.cacheRead,
    cacheCreation: total.cacheWrite,
    cacheCreation1h: total.cacheWrite1h,
  };
}

/** Machine-readable round usage, kept separate from the turn total for audits. */
export function formatNativeRoundLog(args: {
  at: string;
  sessionId?: string;
  round: number;
  usage: RoundUsage;
  compacted: boolean;
}): string {
  const { usage } = args;
  return `[native] round: at=${args.at} session_key=${args.sessionId ?? "unknown"} round=${args.round} `
    + `input=${usage.input} cache_read=${usage.cacheRead} cache_write=${usage.cacheWrite} `
    + `output=${usage.output} compacted=${args.compacted ? "yes" : "no"}`;
}

/**
 * Cleans the blocks before they go back to the API.
 *
 * WE build them while streaming, initialised with the fields they will need: a
 * `text` block is born with `input: {}` beside it, a `tool_use` with
 * `text: ""`. That scaffolding is ours, and the API refuses it with "Extra
 * inputs are not permitted" on the next round: not on the first turn, only once
 * the agent uses a tool and the history goes back.
 *
 * Every block type gets exactly what that type allows.
 */
export function forApi(blocks: Block[]): Block[] {
  return blocks.map((b) => {
    switch (b.type) {
      case "text":
        return { type: "text", text: b.text ?? "" };
      case "tool_use":
        return { type: "tool_use", id: b.id, name: b.name, input: b.input ?? {} };
      case "thinking":
        // Thinking goes back WHOLE, signature included because the API refuses
        // it without one, but ONLY with the fields that type allows. "Whole"
        // does not mean "as is": the block in hand is the one we built while
        // streaming, and before this line it carried our scaffolding along.
        return { type: "thinking", thinking: b.thinking ?? "", ...(b.signature ? { signature: b.signature } : {}) };
      case "redacted_thinking":
        // Encrypted by the API: the body goes back and nothing else.
        return { type: "redacted_thinking", data: b.data };
      default:
        return b;
    }
  });
}

/**
 * HOW A ROUND THAT DID NOT ASK FOR TOOLS ENDED.
 *
 * The rule that matters is the second one, and it was missing. `stop_reason`
 * was read for `max_tokens` and NOTHING else: every other value, `null`
 * included, came out as `{end: "end_turn"}` - a natural end, no notice, no
 * retry. And `null` is precisely the value you get when the SSE body ends
 * without a `message_delta`, that is when the stream dies halfway through.
 *
 * The tell is the one already written for a truncated call: a round that
 * carries `tool_use` blocks and did NOT close with `tool_use` was INTERRUPTED
 * while the model was writing the call. Whatever the reason. A healthy turn
 * closes with `end_turn` and no `tool_use` block, so this never touches it.
 *
 * `max_tokens` keeps its own end even with tool blocks: the output cap cut it,
 * which is a different (and honest) sentence. `runAgentTurn` resumes it a capped
 * number of times (`MAX_TOKENS_RETRIES`) before this end is reported.
 */
/** Exported for the test: it decides the verdict of a round, and the 21/09
 *  defect (a refusal without `cause`, so without a banner) lived in one of
 *  its branches. */
export function roundEnd(
  stopReason: string | null,
  toolUseCount: number,
  blockCount: number,
  stopDetails: StopDetails | null,
): TurnEndInfo {
  if (stopReason === "max_tokens") return { end: "max_tokens" };
  // A REFUSAL IS AN ANSWER, and it used to leave through the door marked
  // "finished naturally".
  //
  // The API answers 200, sets `stop_reason: "refusal"`, sends zero content
  // blocks and zero output tokens, and puts the reason in `stop_details`. Every
  // value other than `max_tokens` fell through to `end_turn` here, so the turn
  // was declared a natural end with nothing in it, and the route stamped the
  // generic «no answer» notice on the row. Measured on topic:06519a5d: six
  // turns in a row over two days, each one billed 98k-113k prompt tokens for
  // zero output, and not one line in the log saying the word refusal. The
  // conversation could not heal by itself either, the same history goes back
  // up every time, so the person kept pressing Retry against a verdict nobody
  // had told them about. allow-italian: quotes the notice the route writes
  //
  // `refusal` is already a `TurnEnd` the rest of the system understands:
  // `consumesAttempt` returns false for it (retrying an identical request buys
  // the identical refusal) and `describeTurnEnd` has its sentence.
  if (stopReason === "refusal") {
    // THE CAUSE TRAVELS WITH THE VERDICT, or the verdict doesn't show.
    //
    // `end` says WHAT happened, `cause` says WHO closed the turn, and it's
    // `cause` that the banner above the composer renders and that
    // `stream:end` puts on the wire (both ignore an `error` block that
    // lacks it). Without it, the refusal stayed a block at the bottom of the
    // bubble: on topic:a5c4a915, on 21/09, the 19th out of 19 under a stack
    // of tool calls, and the chat looked "stuck with no feedback".
    return { end: "refusal", cause: "refusal", detail: refusalDetail(stopDetails) };
  }
  if (toolUseCount > 0) {
    const detail =
      `il giro portava ${toolUseCount} chiamata/e a strumenti ma si e' chiuso con `
      + `stop_reason=${stopReason ?? "null"}: lo stream si e' interrotto mentre il modello `
      + `scriveva la chiamata, il turno non e' finito da solo`;
    return { end: "error", cause: "provider-error", detail };
  }
  // NOT ONE BLOCK CAME BACK. A round that produced nothing at all is only a
  // natural end if the model said so: `null` is what the stream leaves behind
  // when the body ends before `message_delta`, and calling that `end_turn`
  // hides a dead stream behind a full stop. `end_turn` with no blocks keeps its
  // old road, there the notice with its Retry button is the right answer.
  if (blockCount === 0 && stopReason !== "end_turn") {
    return {
      end: "error",
      cause: "provider-error",
      detail: `il giro si e' chiuso con stop_reason=${stopReason ?? "null"} senza produrre nemmeno un blocco`,
    };
  }
  return { end: "end_turn" };
}

/**
 * The refusal in one line: the API's own explanation when it sent one, its
 * category when that is all there is.
 *
 * Nothing is invented. A refusal with no reason attached is still worth saying
 * out loud, because the alternative, the one this replaces, was saying
 * nothing at all.
 */
function refusalDetail(details: StopDetails | null): string {
  const explanation = details?.explanation?.trim();
  if (explanation) return explanation;
  const category = details?.category?.trim();
  return category
    ? `rifiuto dell'API (${category}), senza spiegazione`
    : "rifiuto dell'API, senza spiegazione";
}

/**
 * The `tool_result.content` an API-bound message carries for one tool call.
 *
 * EVERY RESULT IS CLIPPED HERE, whichever family produced it (machine, Topics,
 * MCP): one place, one budget. The UI above gets the whole output; what enters
 * the history is head and tail with a notice on how to read the rest. Without
 * this, two big reads in one round could push a 200k window past its limit on
 * their own, and the resulting 400 sat in the session for good. The same clip,
 * tighter, is what the compaction applies to the tail when everything else has
 * failed.
 *
 * AN IMAGE NEVER GOES THROUGH `clipToolResult`: that function slices a string
 * by character count, and slicing base64 produces bytes that no longer decode
 * to anything. Only the text half of an image result is clipped; the image
 * blocks ride along untouched.
 *
 * EVERY IMAGE GOES THROUGH `normalizeImage` HERE, and only here: this is the
 * one seam shared by `read_file`, an inline screenshot and an MCP server's
 * answer, whatever `mediaType` each of them thought it was sending. The real
 * format and size come from the bytes themselves, resized/recompressed under
 * a byte cap so a multi-megabyte screenshot cannot blow the request body into
 * a 413, see `image-normalize.ts`. An image that cannot be made safe (over
 * the caps with no `sips` on this OS, an SVG, an undecodable format) becomes
 * TEXT naming the problem, by the label its tool gave it,
 * instead of a block the API is going to reject, which would otherwise repeat
 * on every following turn since the history never changes on its own.
 */
export async function toolResultContent(out: ToolResult): Promise<string | Block[]> {
  // References only: the API refuses a `tool_reference` next to a text block.
  if (out.references?.length) {
    return out.references.map((name): Block => ({ type: "tool_reference", tool_name: name }));
  }
  const images = out.images;
  if (!images || images.length === 0) return clipToolResult(out.content, RESULT_HEAD_CHARS, RESULT_TAIL_CHARS);

  const blocks: Block[] = [];
  const notes: string[] = [];
  for (const img of images) {
    const outcome = await normalizeImage(Buffer.from(img.data, "base64"), img.label);
    if (outcome.kind === "image") {
      blocks.push({
        type: "image",
        source: { type: "base64", media_type: outcome.image.mediaType, data: outcome.image.data },
      } as Block);
    } else {
      notes.push(outcome.text);
    }
  }
  // The notes are clipped with the caption, under the same budget: an SVG's
  // note carries its whole markup.
  const text = clipToolResult(
    notes.length > 0 ? `${out.content}\n\n${notes.join("\n")}` : out.content,
    RESULT_HEAD_CHARS, RESULT_TAIL_CHARS,
  );
  if (blocks.length === 0) return text;
  return [{ type: "text", text }, ...blocks] as Block[];
}
