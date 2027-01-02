/**
 * @covers KANBAN-LANDING-MARK-01
 */
import { describe, expect, test } from "bun:test";
import { landingOf, NO_OWNERSHIP, turnOf, type CardOwnership } from "./step-owners";

const own = (over: Partial<CardOwnership>): CardOwnership => ({ ...NO_OWNERSHIP, ...over });

describe("how a card will end", () => {
  test("by itself only where nobody is asked for a yes", () => {
    expect(landingOf({ autoMergeIntent: "board" })).toBe("approval_by_person");
    expect(landingOf({ autoMergeIntent: "board", ownership: own({ boardAutoMerge: true }) })).toBe("alone");
    expect(landingOf({ autoMergeIntent: "yes" })).toBe("alone");
    expect(landingOf({ autoMergeIntent: "no", ownership: own({ boardAutoMerge: true }) })).toBe("approval_by_person");
    expect(landingOf({ autoMergeIntent: "ai_ask", ownership: own({ boardAutoMerge: true }) })).toBe("approval_after_verdict");
    const on = (card: CardOwnership["card"]) => own({ boardAutoMerge: true, card });
    expect(landingOf({ autoMergeIntent: "board", ownership: on({ review: "person" }) })).toBe("review_by_person");
    expect(landingOf({ autoMergeIntent: "board", ownership: on({ work: "ai_ask" }) })).toBe("review_then_ask");
    expect(landingOf({ autoMergeIntent: "yes", ownership: own({ hold: { by: "attilio", quote: null, at: "2026-12-31T00:00:00Z" } }) })).toBe("taken");
  });

  test("the mark and the drawer's line read one rule", () => {
    const card = { status: "review", autoMergeIntent: "board" as const, reviewCleared: true, ownership: own({ boardAutoMerge: true }) };
    expect(turnOf(card)?.who).toBe("ai");
    expect(landingOf(card)).toBe("alone");
  });
});
