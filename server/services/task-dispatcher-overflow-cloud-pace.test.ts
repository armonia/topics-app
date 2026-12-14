/**
 * The cloud spend pace on the overflow lane: a card held in the local queue says why.
 * @covers KANBAN-132
 */
import { describe, expect, it } from "bun:test";
import { cloudPaceHoldOf } from "./dispatch-block-signal";
import { CARD, harness, settleTwoRounds } from "./task-dispatcher-overflow.harness";

describe("overflow: cloud over its pace", () => {
  it("a card kept in the local queue by the pace carries the reason", async () => {
    const h = harness({ pcOnline: false, paceReason: "cloud over pace" });
    h.seed(CARD);
    await settleTwoRounds(h);
    expect(h.task(CARD).machineId).toBeNull();
    expect(h.created).toEqual([]);
    expect(cloudPaceHoldOf(CARD)).toBe("cloud over pace");
  });
});

