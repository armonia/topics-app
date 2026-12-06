/** @covers KANBAN-76 */
import { describe, expect, test } from "bun:test";
import { cloudCapacity, readCloudCapacity, setCloudCapacityReader } from "./capacity";

describe("cloudCapacity", () => {
  test("16 GB per live session, free seats from the measured slots", () => {
    expect(cloudCapacity({ liveSessions: 3, slots: 8, quotaLeft: 0.4 })).toEqual({
      liveSessions: 3, gbInUse: 48, slots: 8, freeSlots: 5, gbTotal: 128, quotaLeft: 0.4, offReason: null, measuredSlots: null, slotsReason: null, slotsLoweredUntil: null, accounts: null,
    });
  });
  test("unmeasured seats stay null, never 0, and the reason of an off node rides along", () => {
    const c = cloudCapacity({ liveSessions: 0, slots: null, offReason: "no login" });
    expect([c.slots, c.freeSlots, c.gbTotal, c.offReason]).toEqual([null, null, null, "no login"]);
  });
  test("the reader supplies live sessions, the row supplies the seats", () => {
    setCloudCapacityReader(() => ({ liveSessions: 1, offReason: null }));
    expect(readCloudCapacity(4)?.freeSlots).toBe(3);
    setCloudCapacityReader(null);
  });
  test("a reader that throws reads as nothing", () => {
    setCloudCapacityReader(() => { throw new Error("x"); });
    expect(readCloudCapacity(4)).toBeNull();
    setCloudCapacityReader(null);
  });
});
