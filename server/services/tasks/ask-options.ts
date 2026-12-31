/**
 * THE ANSWERS A DELIVERY OFFERS beside its `human_ask`, as they are kept on the row (`tasks.human_ask_options`).
 * Stored with the question they belong to, so a `human_ask` rewritten by anybody drops them by itself.
 * And the refusal of an agent's question for a person that comes with nothing to press.
 */
import { askNeedsPerson } from "../../../shared/workflow";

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

const HOW_TO_ANSWER = '2 to 6, one line each, your pick first and ending with " (recommended)" (" (consigliata)" in Italian)';
const hasAnswers = (options: unknown): boolean => Array.isArray(options) && options.length > 0;

/** Why an agent's `human_ask` cannot be taken without answers, or null. `open`: declared as one only free words answer. */
export function unansweredAskRefusal(ask: unknown, askClass: unknown, options: unknown, open: unknown): string | null {
  if (typeof ask !== "string" || open === true || hasAnswers(options)) return null;
  // The server's own reading of whose question it is: a technical one goes back to an agent, not to a person.
  if (!askNeedsPerson(ask, typeof askClass === "string" ? askClass : null)) return null;
  return `a question for a person comes with its answers. Send human_ask_options=["<your pick> (recommended)", "<the other answer>"] (${HOW_TO_ANSWER}). If only free words can answer it, declare it with human_ask_open=true.`;
}

/** A comment's last words are a question: punctuation and markdown that close it aside. */
const ENDS_ASKING = /\?[\s"'»”)\]*_`]*$/;

/** The same for a comment a person must read (`for_person`): one that ends by asking them, with nothing to press. */
export function unansweredCommentRefusal(content: unknown, forPerson: unknown, options: unknown, open: unknown): string | null {
  if (forPerson !== true || open === true || typeof content !== "string" || hasAnswers(options)) return null;
  if (!ENDS_ASKING.test(content.trim())) return null;
  return `a question for a person comes with its answers. Send options=["<your pick> (recommended)", "<the other answer>"] (${HOW_TO_ANSWER}). If only free words can answer it, declare it with open_question=true.`;
}
