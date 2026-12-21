/**
 * A chat that waits only on a card it opened is not idle: the card-outcome wake
 * will start its next turn, so the goal loop must not nudge it.
 *
 * @covers SUBAGENT-12
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { backgroundOfTurn } from "./goal-continuation";
import { turnCanContinueGoal } from "./goal-loop";
import { _resetCardOutcomeRegistry, noteCardClosed, noteCardOpen } from "../lib/card-outcome-registry";

const idle = { backgroundState: () => "none" };
const SK = "topic:card-wait";

describe("backgroundOfTurn, open cards", () => {
  beforeEach(() => _resetCardOutcomeRegistry());

  test("an open registered card is background work and the goal does not nudge", () => {
    noteCardOpen(SK, "card-1");
    const bg = backgroundOfTurn(idle, SK);
    expect(bg.backgroundWork).toBe(true);
    const turn = { sessionKey: SK, topicId: "t", dispatched: false, end: "end_turn", discarded: false, pendingAsk: false, usedTools: true, lastAssistantText: "waiting", ...bg } as never;
    expect(turnCanContinueGoal(turn, { status: "active" } as never)).toBe(false);
  });

  test("once the card has its outcome nothing is owed", () => {
    noteCardOpen(SK, "card-1");
    noteCardClosed(SK, "card-1");
    expect(backgroundOfTurn(idle, SK).backgroundWork).toBe(false);
  });
});
