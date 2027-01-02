/**
 * @covers KANBAN-105
 */
import { describe, expect, test } from "bun:test";
import { parseOwnerNames, waitOnPerson, waitsLineAsk } from "./waits-on-person";

const question = { content: "Prima:\n```question\nUso Postgres?\n- sì\n- no\n```", author: "agent:claude" };
const OWNERS = { ownerNames: ["Dora"] };
const NOW = Date.parse("2026-12-01T12:00:00Z");
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();

describe("waitOnPerson", () => {
  test("one reason per card, the most specific first", () => {
    expect(waitOnPerson({ status: "review" }, [question])).toEqual({ reason: "question", detail: "Uso Postgres?" });
    expect(waitOnPerson({ status: "review", human_ask: " Ti piace? " }, [])).toEqual({ reason: "human_ask", detail: "Ti piace?" });
    expect(waitOnPerson({ status: "backlog", dispatch_state: "failed", description: "aspetta: dora — ok?" }, [], OWNERS))
      .toEqual({ reason: "waits", detail: "ok?" });
    expect(waitOnPerson({ status: "review" }, [])).toEqual({ reason: "review" });
  });

  test("the CI column is the queue's turn, done asks nothing", () => {
    expect(waitOnPerson({ status: "review", stage: "ci" }, [])).toBeNull();
    expect(waitOnPerson({ status: "done", description: "aspetta: dora" }, [question], OWNERS)).toBeNull();
  });

  test("a card parked for a machine or setup cause waits for nobody; a wait that ran out waits for a person", () => {
    expect(waitOnPerson({ status: "backlog", dispatch_state: "failed", dispatch_error: "CLI exited 1" }, [])).toBeNull();
    expect(waitOnPerson({ status: "backlog", dispatch_state: "blocked", dispatch_error: "no worktree" }, [])).toBeNull();
    expect(waitOnPerson({ status: "backlog", dispatch_state: "waited_out", dispatch_error: "nobody answered" }, []))
      .toEqual({ reason: "parked", detail: "nobody answered" });
    expect(waitOnPerson({ status: "backlog", dispatch_state: "waited_out" }, [])).toEqual({ reason: "parked" });
    expect(waitOnPerson({ status: "backlog", dispatch_state: "stopped" }, [])).toBeNull();
    expect(waitOnPerson({ status: "todo", dispatch_state: "waited_out" }, [])).toBeNull();
  });

  test("a parked card that carries a classed ask or a waits line still waits for a person", () => {
    expect(waitOnPerson({ status: "backlog", dispatch_state: "failed", human_ask: "Retry?", human_ask_class: "decision" }, []))
      .toEqual({ reason: "human_ask", detail: "Retry?" });
    expect(waitOnPerson({ status: "backlog", dispatch_state: "blocked", description: "aspetta: dora" }, [], OWNERS)).toEqual({ reason: "waits" });
  });

  test("a card that carries the derived «awaiting an answer» flag waits with a question, no thread needed", () => {
    expect(waitOnPerson({ status: "in_progress", awaitingAnswer: true }, [])).toEqual({ reason: "question" });
    expect(waitOnPerson({ status: "in_progress", awaitingAnswer: false }, [])).toBeNull();
    expect(waitOnPerson({ status: "done", awaitingAnswer: true }, [])).toBeNull();
    // The thread's own question keeps its text when the flag is set too.
    expect(waitOnPerson({ status: "todo", awaitingAnswer: true }, [question])).toEqual({ reason: "question", detail: "Uso Postgres?" });
  });
});

describe("the owner of the waits line", () => {
  test("only an owner named in the setting counts; an empty list names nobody", () => {
    const card = { status: "backlog", description: "Piano.\naspetta: Dora — l'elenco è completo?" };
    expect(waitOnPerson(card, [])).toBeNull();
    expect(waitOnPerson(card, [], { ownerNames: [] })).toBeNull();
    expect(waitOnPerson(card, [], { ownerNames: ["Marta"] })).toBeNull();
    expect(waitOnPerson(card, [], OWNERS)).toEqual({ reason: "waits", detail: "l'elenco è completo?" });
    expect(waitOnPerson(card, [], { ownerNames: ["marta", "DORA"] })?.reason).toBe("waits");
  });

  test("a name with a regex character is matched as text, and a longer name does not match a shorter one", () => {
    expect(waitsLineAsk("aspetta: A.B — ok?", ["A.B"])).toBe("ok?");
    expect(waitsLineAsk("aspetta: AxB — ok?", ["A.B"])).toBeNull();
    expect(waitsLineAsk("aspetta: Doraemon — ok?", ["Dora"])).toBeNull();
    // A sentence that names the line, as `code`, is not the line.
    expect(waitsLineAsk("o la riga `aspetta: dora`: a posto.", ["Dora"])).toBeNull();
    expect(waitsLineAsk("o la riga `aspetta: dora`: a posto.\naspetta: Dora — quale?", ["Dora"])).toBe("quale?");
    expect(waitsLineAsk("aspetta: Dora", ["Dora"])).toBeNull();
  });

  test("the setting is read from a JSON list, a comma list or an array, trimmed and without duplicates", () => {
    expect(parseOwnerNames('["Dora"," dora ","Marta"]')).toEqual(["Dora", "Marta"]);
    expect(parseOwnerNames("Dora, Marta")).toEqual(["Dora", "Marta"]);
    expect(parseOwnerNames(["Dora", 3, ""])).toEqual(["Dora"]);
    expect(parseOwnerNames(null)).toEqual([]);
  });

  test("a waits line past the first 240 characters of the description is still seen", () => {
    const description = `${"x".repeat(400)}\naspetta: Dora — ok?`;
    expect(waitOnPerson({ status: "backlog", description }, [], OWNERS)).toEqual({ reason: "waits", detail: "ok?" });
  });
});

describe("a review and the scheduled reviewer", () => {
  const review = { status: "review", reviewAt: at(600), reviewIntervalMinutes: 60 };

  test("with no reviewer on the board a review waits for a person, as it always did", () => {
    expect(waitOnPerson({ status: "review", reviewAt: at(1) }, [], { now: NOW })).toEqual({ reason: "review" });
    expect(waitOnPerson({ status: "review", reviewAt: at(1), reviewIntervalMinutes: 0 }, [], { now: NOW })).toEqual({ reason: "review" });
  });

  test("with a reviewer, a review it has not given up on yet is not a person's", () => {
    expect(waitOnPerson({ ...review, reviewAt: at(100) }, [], { now: NOW })).toBeNull();
    expect(waitOnPerson({ ...review, reviewAt: at(600), lastPassAt: at(100) }, [], { now: NOW })).toBeNull();
  });

  test("a review past twice the interval with no pass is a person's", () => {
    expect(waitOnPerson({ ...review, reviewAt: at(121) }, [], { now: NOW })).toEqual({ reason: "review" });
    expect(waitOnPerson({ ...review, reviewAt: at(119) }, [], { now: NOW })).toBeNull();
    // The clock runs from the last pass when there was one.
    expect(waitOnPerson({ ...review, reviewAt: at(600), lastPassAt: at(121) }, [], { now: NOW })).toEqual({ reason: "review" });
  });

  test("a verdict «person» on this commit hands the review over at once", () => {
    expect(waitOnPerson({ ...review, reviewAt: at(1), reviewVerdictPerson: true }, [], { now: NOW })).toEqual({ reason: "review" });
  });

  test("a classed ask, a question and a waits line are a person's whatever the reviewer does", () => {
    expect(waitOnPerson({ ...review, reviewAt: at(1), human_ask: "Il colore?", human_ask_class: "visual" }, [], { now: NOW }))
      .toEqual({ reason: "human_ask", detail: "Il colore?" });
    expect(waitOnPerson({ ...review, reviewAt: at(1) }, [question], { now: NOW })?.reason).toBe("question");
    expect(waitOnPerson({ ...review, reviewAt: at(1), description: "aspetta: Dora" }, [], { now: NOW, ...OWNERS })?.reason).toBe("waits");
  });

  test("an ask with no class is the reviewer's to answer while it is on the board, and a person's when it is not", () => {
    expect(waitOnPerson({ ...review, reviewAt: at(1), human_ask: "Va bene?" }, [], { now: NOW })).toBeNull();
    expect(waitOnPerson({ status: "review", reviewAt: at(1), human_ask: "Va bene?" }, [], { now: NOW }))
      .toEqual({ reason: "human_ask", detail: "Va bene?" });
    // Outside review the reviewer has no say.
    expect(waitOnPerson({ status: "in_progress", reviewIntervalMinutes: 60, human_ask: "Va bene?" }, [], { now: NOW })?.reason).toBe("human_ask");
  });
});

/** @covers KANBAN-REVIEW-PLACE-01 */
describe("a technical question", () => {
  test("is never quoted to a person: the card waits for its review, or for nobody", () => {
    const card = { status: "review", human_ask: "Which parser?", human_ask_class: "technical" };
    expect(waitOnPerson(card, [])).toEqual({ reason: "review" });
    expect(waitOnPerson({ ...card, reviewAt: at(1), reviewIntervalMinutes: 60 }, [], { now: NOW })).toBeNull();
  });
});
