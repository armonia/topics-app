/** @covers KANBAN-76 */
import { describe, expect, test } from "bun:test";
import { cloudCapacity, cloudOffReason, readCloudCapacity, setCloudCapacityReader } from "./capacity";

describe("cloudCapacity", () => {
  test("16 GB per live session, free seats from the measured slots", () => {
    expect(cloudCapacity({ liveSessions: 3, slots: 8, quotaLeft: 0.4 })).toEqual({
      liveSessions: 3, gbInUse: 48, slots: 8, freeSlots: 5, gbTotal: 128, quotaLeft: 0.4, offReason: null, slotsReason: null, accounts: null, pace: [],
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
  test("a limit on the row lowers the measured seats; without one, all of them", () => {
    expect(cloudCapacity({ liveSessions: 3, slots: 8, measuredSlots: 32 })).toMatchObject({ slots: 8, freeSlots: 5, gbTotal: 128 });
    expect(cloudCapacity({ liveSessions: 3, slots: null, measuredSlots: 32 })).toMatchObject({ slots: 32, freeSlots: 29 });
    expect(cloudCapacity({ liveSessions: 0, slots: 16, measuredSlots: 4 }).slots).toBe(4);
    expect(cloudCapacity({ liveSessions: 0, slots: 0, measuredSlots: 32 }).slots).toBe(0);
  });
  test("a reader that throws reads as nothing", () => {
    setCloudCapacityReader(() => { throw new Error("x"); });
    expect(readCloudCapacity(4)).toBeNull();
    setCloudCapacityReader(null);
  });
});

describe("cloudOffReason", () => {
  const base = { enabled: true, switchedOff: false, configDirs: 0, env: null, switcherAccounts: 0 };
  test("enabled at boot but refused by the environment probe: the refusal is the reason, not null", () => {
    expect(cloudOffReason({ ...base, env: { ok: false, reason: "profilo x: 401" } })).toBe("profilo x: 401");
  });
  test("dedicated folders hiding a usable rotation are named", () => {
    expect(cloudOffReason({ ...base, configDirs: 4, switcherAccounts: 2, env: { ok: false, reason: "401" } }))
      .toContain("rotation over 2 switcher accounts is off");
  });
  test("ready or not yet asked reads as on", () => {
    expect(cloudOffReason({ ...base, env: { ok: true, reason: "" } })).toBeNull();
    expect(cloudOffReason(base)).toBeNull();
  });
  test("disabled at boot keeps its causes", () => {
    expect(cloudOffReason({ ...base, enabled: false, switchedOff: true })).toBe("switched off by setting");
    expect(cloudOffReason({ ...base, enabled: false, configDirs: 1 })).toBe("no dedicated login can open cloud sessions");
  });
});
