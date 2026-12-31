/** The inputs by which a question for a person travels with its answers, on the board's tools. */
import { HUMAN_ASK_CLASS_SCHEMA, USER_ASK_CLASS_SCHEMA } from "../../shared/ask-class";
import { ASK_KINDS } from "../../shared/open-questions";

export { USER_ASK_CLASS_SCHEMA };

/** How a question for a person is said, on a delivery and on a comment alike (`tasks/ask-fields.ts`). */
const SAID = {
  human_ask_short: { type: "string", description: "The question in ONE sentence, max 90 characters, in the person's language. No card or PR numbers, ids, paths, file names or commands: they read it alone." },
  human_ask_yes: { type: "string", description: "What a yes does, one sentence, max 140, same limits. For a choice." },
  human_ask_kind: { type: "string", enum: [...ASK_KINDS], description: 'choice (default: needs options and human_ask_yes), open (free words), password, phone, hands (their gesture), news (nothing to decide, one «I read it»).' },
  human_ask_topic: { type: "string", description: "Questions with the same key are shown together. Optional." },
} as const;

/** What goes with a delivery's `human_ask`. */
export const HUMAN_ASK_SCHEMAS = {
  human_ask_class: HUMAN_ASK_CLASS_SCHEMA,
  ...SAID,
  human_ask_options: {
    type: "array",
    items: { type: "string" },
    description:
      'The answers of a choice, buttons on the card: 2 to 6 short ones, your pick FIRST ending with " (consigliata)" (" (recommended)" in English). A question for a person is refused without human_ask_short and, for a choice, without these and human_ask_yes. Send everything in the same call as `human_ask`.',
  },
} as const;

/** What says who a comment is for, and how its question is said. */
export const FOR_PERSON_SCHEMAS = {
  for_person: { type: "boolean", description: "True when the person must read this: an answer to them, a request written in prose, or a review that sends the card back. Without it (and without `options`) the comment is a note between agents (verdict, progress, wait) and the card folds it under «Details». A comment that asks a person (with `options`, or for_person ending in a question) is refused without human_ask_short and, for a choice, `options` and human_ask_yes." },
  ...SAID,
} as const;

/** The same two sentences on a question pinned above a chat: the asker's to add, never required. */
export const OPEN_QUESTION_SAID = {
  short: { type: "string", description: "The question in ONE sentence, max 90 characters, when `question` is long. Optional; same forms refused." },
  yes: { type: "string", description: "What a yes does, one sentence, max 140. Optional." },
} as const;
