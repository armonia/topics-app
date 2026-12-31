/** The inputs by which a question for a person travels with its answers, on the board's tools. */
import { HUMAN_ASK_CLASS_SCHEMA, USER_ASK_CLASS_SCHEMA } from "../../shared/ask-class";

export { USER_ASK_CLASS_SCHEMA };

/** What goes with a delivery's `human_ask`. */
export const HUMAN_ASK_SCHEMAS = {
  human_ask_class: HUMAN_ASK_CLASS_SCHEMA,
  human_ask_options: {
    type: "array",
    items: { type: "string" },
    description:
      'When `human_ask` is a choice, its answers: the card draws one button for each, and the person decides there. 2 to 6 short answers, your pick FIRST and ending with " (consigliata)" (" (recommended)" in English); a few words of why may precede it in brackets. Each answer says what will happen, so it reads on its own. Send it in the same call as `human_ask`. A question for a person is refused without them, unless `human_ask_open` says only free words can answer it.',
  },
  human_ask_open: { type: "boolean", description: "The `human_ask` cannot be a choice: only free words answer it, so it comes without `human_ask_options`." },
} as const;

/** What says who a comment is for, and whether its question has answers to press. */
export const FOR_PERSON_SCHEMAS = {
  for_person: { type: "boolean", description: "True when the person must read this: an answer to them, a request written in prose, or a review that sends the card back. Without it (and without `options`) the comment is a note between agents (verdict, progress, wait) and the card folds it under «Details». One that ends by asking them something is refused without `options`, unless `open_question` is true." },
  open_question: { type: "boolean", description: "The question in this comment cannot be a choice: only free words answer it, so it comes without `options`." },
} as const;
