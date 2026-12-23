/** @covers OPENQ-07 */
import { describe, expect, test } from "bun:test";
import { answersOpenQuestion, joinOpenQuestionParts, openQuestionAnswerLead, readableAnswers, splitOpenQuestionAnswers } from "./open-questions";

const q = { id: "60b8b805-aaaa-bbbb-cccc-000000000000", question: "Which database?" };
const lead = openQuestionAnswerLead(q);

describe("the parts of a message that answers open questions", () => {
  test("a queued batch keeps the note, and each answer, apart", () => {
    const content = `first a note\n\n${lead} Postgres\nwith replicas\n\n${openQuestionAnswerLead({ ...q, question: "Ship «v2» today?" })} yes`;
    expect(splitOpenQuestionAnswers(content)).toEqual([
      { kind: "text", text: "first a note" },
      { kind: "answer", lead, question: "Which database?", answer: "Postgres\nwith replicas" },
      { kind: "answer", lead: "Answer to open question 60b8b805 «Ship «v2» today?»:", question: "Ship «v2» today?", answer: "yes" },
    ]);
    expect(joinOpenQuestionParts(splitOpenQuestionAnswers(content))).toBe(content);
    expect(readableAnswers(content)).toBe("first a note\n\nWhich database? → Postgres\nwith replicas\n\nShip «v2» today? → yes");
  });

  test("a question that quotes a name before a colon is not cut there", () => {
    const text = `${openQuestionAnswerLead({ ...q, question: "Keep «old»: yes or no?" })} no`;
    expect(splitOpenQuestionAnswers(text)[0]).toMatchObject({ question: "Keep «old»: yes or no?", answer: "no" });
  });

  test("an edited answer still closes its question", () => {
    const [part] = splitOpenQuestionAnswers(`${lead} Postgres`);
    const edited = joinOpenQuestionParts([{ ...(part as Extract<typeof part, { kind: "answer" }>), answer: "SQLite" }]);
    expect(edited).toBe(`${lead} SQLite`);
    expect(answersOpenQuestion(edited, q)).toBe(true);
  });

  test("a text cut inside the question shows no lead either", () => {
    expect(readableAnswers("Answer to open question 60b8b805 «A very long questi")).toBe("A very long questi");
  });

  test("an ordinary message is left as it is", () => {
    for (const text of ["", "hello", "he said «Answer to open question» twice", "  spaced  "]) expect(readableAnswers(text)).toBe(text);
  });
});
