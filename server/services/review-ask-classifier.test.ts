/**
 * @covers KANBAN-REVIEW-ASK-01
 */
import { describe, expect, it } from "bun:test";
/**
 * @covers KANBAN-REVIEW-ASK-01
 */
import { askIsAgentsOwn, classifyAsk, openQuestionOf, parseOwner, technicalAskNote, TECHNICAL_ASK_NOTE, type AskOwner } from "./review-ask-classifier";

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

  it("a delivery whose only option is the land action is no question; a mixed or technical block still is", () => {
    expect(openQuestionOf(null, "Fatto.\n```question\nPronto?\n- Landa su main\n```")).toBe("");
    expect(openQuestionOf(null, "```question\nPronto?\n- Landa su main\n- Aspetta, ho un dubbio\n```")).not.toBe("");
    expect(openQuestionOf(null, "```question\nWhich order?\n- schema first\n- editor first\n```")).toContain("Which order?");
  });

  it("a technical question in a block goes to the model and comes back to the agent; the delivery never reaches it", async () => {
    const asked: string[] = [];
    const ask = (p: string) => { asked.push(p); return Promise.resolve("AGENT\ntechnical"); };
    const delivery = openQuestionOf(null, "```question\nPronto?\n- Landa su main\n```");
    expect(delivery).toBe("");
    const real = openQuestionOf(null, "```question\nWhich order?\n- a\n- b\n```");
    expect(await classifyAsk(real, undefined, { ask })).toBe("agent");
    expect(asked.length).toBe(1);
  });

  it("parses the verdict word and writes the note the sweep counts", () => {
    expect(parseOwner("  AGENT\nwhy")).toBe("agent");
    expect(parseOwner("PERSON")).toBe("person");
    expect(technicalAskNote("Which?").startsWith(TECHNICAL_ASK_NOTE)).toBe(true);
  });
});

describe("server-written questions", () => {
  // 14/12: the sight-ok hold of the automatic review went to the model, came back "agent", and the card bounced.
  it("a `system` question stays with a person and never reaches the model", async () => {
    let called = 0;
    const ask = async () => { called++; return "AGENT"; };
    const held = "la revisione dice di unire, ma il server la tiene finché una persona non la guarda (tocca l'interfaccia)"; // allow-italian: server wording
    expect(await classifyAsk(held, "system", { ask })).toBe("person");
    expect(await classifyAsk("Fase CI ferma: il land non è andato", "system", { ask })).toBe("person"); // allow-italian: server wording
    expect(called).toBe(0);
  });
});

describe("askIsAgentsOwn", () => {
  it("a human_ask is judged only when the server proved an agent wrote it", () => {
    expect(askIsAgentsOwn("Quale libreria uso?", "agent")).toBe(true);
    expect(askIsAgentsOwn("Quale libreria uso?", null)).toBe(false);
    expect(askIsAgentsOwn("Quale libreria uso?", "system")).toBe(false);
  });
  it("with no human_ask the question is the agent's own comment block", () => {
    expect(askIsAgentsOwn("", null)).toBe(true);
  });
});
