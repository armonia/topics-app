/** @covers KANBAN-64 */
import { describe, expect, it } from "bun:test";
import { cardAttemptCap, cardCapQuestion, cardCostCapCents } from "./card-spend-cap";

const base = { attempts: 3, costCents: 500, priorStops: 0, lastCause: "CI rossa sulla PR\naltro", attemptCap: 8, costCapCents: null };

describe("card lifetime ceiling", () => {
  it("reads the settings: 8 launches by default, 0 switches it off, no cost cap unless set", () => {
    expect(cardAttemptCap({})).toBe(8);
    expect(cardAttemptCap({ TOPICS_CARD_ATTEMPT_CAP: "0" })).toBe(0);
    expect(cardCostCapCents({})).toBeNull();
    expect(cardCostCapCents({ TOPICS_CARD_COST_CAP_USD: "30" })).toBe(3000);
  });

  it("stops on spend alone, with the first line of the last cause", () => {
    expect(cardCapQuestion(base)).toBeNull();
    const q = cardCapQuestion({ ...base, costCents: 3000, costCapCents: 3000 })!;
    expect(q).toContain("3 tentativi, $30.00 spesi, ultima causa: CI rossa sulla PR.");
  });

  it("each stop a person answered grants one more budget; 0 never stops", () => {
    expect(cardCapQuestion({ ...base, attempts: 9, priorStops: 1 })).toBeNull();
    expect(cardCapQuestion({ ...base, attempts: 16, priorStops: 1 })).not.toBeNull();
    expect(cardCapQuestion({ ...base, attempts: 500, attemptCap: 0 })).toBeNull();
  });
});
