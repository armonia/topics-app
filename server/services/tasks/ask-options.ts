/**
 * THE ANSWERS A DELIVERY OFFERS beside its `human_ask`, as they are kept on the row (`tasks.human_ask_options`).
 * Stored with the question they belong to, so a `human_ask` rewritten by anybody drops them by itself.
 */

export const MIN_ASK_OPTIONS = 2;
export const MAX_ASK_OPTIONS = 6;
/** A button's words, its short explanation included: past this it is a paragraph, not a choice. */
export const MAX_ASK_OPTION_CHARS = 200;

/** Why these options cannot be kept, or null. `ask` is the `human_ask` of the same call. */
export function askOptionsRefusal(options: readonly string[] | null | undefined, ask: string | null | undefined): string | null {
  if (options == null) return null;
  if (!ask?.trim()) return "options answer a question: send `human_ask` in the same call";
  if (options.length < MIN_ASK_OPTIONS || options.length > MAX_ASK_OPTIONS) return `expected ${MIN_ASK_OPTIONS} to ${MAX_ASK_OPTIONS} answers, got ${options.length}`;
  if (options.some((o) => !o.trim() || o.includes("\n") || o.length > MAX_ASK_OPTION_CHARS)) return `each answer is one line, not empty, at most ${MAX_ASK_OPTION_CHARS} characters`;
  return null;
}

export function encodeAskOptions(ask: string | null, options: readonly string[] | null | undefined): string | null {
  return ask && options?.length ? JSON.stringify({ ask, options: options.map((o) => o.trim()) }) : null;
}

/** The options of the question the row asks NOW; null when they belong to another one. */
export function decodeAskOptions(raw: unknown, ask: unknown): string[] | null {
  if (typeof raw !== "string" || typeof ask !== "string") return null;
  try {
    const kept = JSON.parse(raw) as { ask?: unknown; options?: unknown };
    return kept.ask === ask && Array.isArray(kept.options) && kept.options.every((o) => typeof o === "string") ? kept.options as string[] : null;
  } catch { return null; }
}
