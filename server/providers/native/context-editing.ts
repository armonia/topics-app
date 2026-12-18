/**
 * API-side context editing (`clear_tool_uses`), the first line of defence
 * before the local compaction.
 *
 * Why: the local compaction rewrites the history, so the prefix the prompt
 * cache holds is gone and the next round pays full price (native hit rate
 * measured at 0.7% over 30 days). The API-side edit clears old tool results
 * on the server, from the oldest, and leaves the stored history untouched:
 * the request we send keeps the same prefix round after round, and the API
 * applies the same edit deterministically.
 *
 * It fires BELOW the local ceiling (`CONTEXT_EDIT_TRIGGER`), so in the normal
 * case the local compaction never gets there; it stays as the fallback for a
 * history that is heavy in other ways (text, images) or for a provider that
 * does not take the beta.
 */
import { windowFor, COMPACT_AT_UNMEASURED } from "./compaction";

/** The beta that authorises `context_management`. The date is part of the name. */
export const BETA_CONTEXT_MANAGEMENT = "context-management-2025-06-27";

/** Fraction of the window at which the API starts clearing: under the local compaction's lowest trigger. */
export const CONTEXT_EDIT_TRIGGER = COMPACT_AT_UNMEASURED - 0.15;

/** Fraction of the window a clearing must free at least: a smaller one would break the cache for nothing. */
export const CONTEXT_EDIT_AT_LEAST = 0.1;

/** How many of the most recent tool uses the clearing never touches. */
export const CONTEXT_EDIT_KEEP = 8;

/** The `context_management` body field for a model, a pure function of the model so the prefix never moves. */
export function contextManagementFor(model: string): Record<string, unknown> {
  const window = windowFor(model);
  return {
    edits: [{
      type: "clear_tool_uses_20250919",
      trigger: { type: "input_tokens", value: Math.round(window * CONTEXT_EDIT_TRIGGER) },
      keep: { type: "tool_uses", value: CONTEXT_EDIT_KEEP },
      clear_at_least: { type: "input_tokens", value: Math.round(window * CONTEXT_EDIT_AT_LEAST) },
    }],
  };
}
