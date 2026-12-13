/**
 * @covers KANBAN-REVIEW-ASK-01
 */
import { describe, expect, it } from "bun:test";
/**
 * @covers KANBAN-REVIEW-ASK-01
 */
import { classifyAsk, isServerAsk, openQuestionOf, parseOwner, technicalAskNote, TECHNICAL_ASK_NOTE, type AskOwner } from "./review-ask-classifier";

/** Questions agents really left in review (paraphrased from the board). */
const TECHNICAL = [
  "Should I translate the strings with AI or hand them to the translators?",
  "Which order should the three jobs run in: schema first or the editor first?",
  "I would translate the remaining pages by machine and review them later. Is that ok, or do you prefer a human translator?",
  "Is this card a duplicate of the earlier one? Should I archive it?",
  "Do I run the proof now or on another card?",
];
const FOR_PERSON = [
  "The customer asks for a refund of the Bumpy order: do I issue it?",
  "Here is the draft email to the AmbientePro contact: shall I send it?",
  "Is the new client logo fine, or do you want another colour?",
];
const PERSON_SET = new Set(FOR_PERSON);

/** A stand-in model that knows the right answer for each question, so the test exercises the whole pipeline around it. */
const model = (prompt: string): Promise<string> => {
  const q = prompt.split("Question:\n")[1] ?? "";
  return Promise.resolve(PERSON_SET.has(q) ? "PERSON\nmoney" : "AGENT\ntechnical");
};
const verdicts = async (ask: (p: string) => Promise<string>): Promise<AskOwner[]> =>
  Promise.all([...TECHNICAL, ...FOR_PERSON].map((q) => classifyAsk(q, null, { ask })));

describe("review ask classifier", () => {
  it("sends the five technical questions back to the agent and keeps the three for the person", async () => {
    const got = await verdicts(model);
    expect(got.slice(0, 5)).toEqual(Array(5).fill("agent"));
    expect(got.slice(5)).toEqual(Array(3).fill("person"));
  });

  it("is red for a classifier that always says person", async () => {
    const always = await verdicts(async () => "PERSON");
    expect(always.slice(0, 5)).not.toEqual(Array(5).fill("agent"));
  });

  it("keeps the card with the person when the model fails or answers nonsense", async () => {
    expect(await classifyAsk(TECHNICAL[0]!, null, { ask: async () => { throw new Error("down"); } })).toBe("person");
    expect(await classifyAsk(TECHNICAL[0]!, null, { ask: async () => "maybe" })).toBe("person");
  });

  it("lets a declared class decide without a model", async () => {
    const boom = async (): Promise<string> => { throw new Error("must not be called"); };
    expect(await classifyAsk(TECHNICAL[0]!, "money", { ask: boom })).toBe("person");
    expect(await classifyAsk(FOR_PERSON[0]!, "technical", { ask: boom })).toBe("agent");
  });

  it("reads the question from the field, else from the question block of the last comment", () => {
    expect(openQuestionOf("Field?", "```question\nBlock?\n```")).toBe("Field?");
    expect(openQuestionOf(null, "text\n```question\nBlock?\n- a\n```")).toBe("Block?\n- a");
    expect(openQuestionOf(null, "no question here")).toBe("");
  });

  it("parses the verdict word and writes the note the sweep counts", () => {
    expect(parseOwner("  AGENT\nwhy")).toBe("agent");
    expect(parseOwner("PERSON")).toBe("person");
    expect(technicalAskNote("Which?").startsWith(TECHNICAL_ASK_NOTE)).toBe(true);
  });
});

describe("isServerAsk", () => {
  it("the CI phase's own questions are not an agent's technical choice", () => {
    expect(isServerAsk("Fase CI ferma: il land dopo la CI verde non è andato")).toBe(true); // allow-italian: server wording
    expect(isServerAsk("Which library should I use?")).toBe(false);
  });
});
