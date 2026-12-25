/** @covers KANBAN-76 */
import { describe, expect, test } from "bun:test";
import { CloudApiError } from "./api";
import { createCloudSlots, isQuotaRefusal, measureCloudSlots } from "./slots";
import { overflowMachinesFrom, effectiveSlots } from "../../services/dispatch-overflow";

const rows = [{ id: "cloud", name: "Cloud Claude", baseUrl: "claude-cloud://", status: "online", slots: null as number | null }];
const wire = (cloudSlots: number | null) =>
  overflowMachinesFrom({ rows, isCloud: () => true, cloudEnabled: true, environmentOk: true, wakeable: false, cloudSlots })[0]!;

function fakeApi(accepts: number, refuseWith?: Error) {
  const stopped: string[] = [];
  let n = 0;
  return {
    stopped,
    defaultEnvironmentId: async () => ({ id: "env" }),
    createSession: async () => { if (n >= accepts) throw refuseWith ?? new Error("refused"); return `s${n++}`; },
    stopSession: async (id: string) => { stopped.push(id); },
  };
}

describe("cloud seats", () => {
  test("a measurement of 24 accepted sessions with no chosen limit offers all 24 to the overflow", async () => {
    const api = fakeApi(24);
    const slots = createCloudSlots({ measure: () => measureCloudSlots(api, "o/r", 32) });
    await slots.measureIfDue();
    expect(slots.slots()).toBe(24);
    expect(api.stopped.length).toBe(24);
    expect(effectiveSlots(wire(slots.slots()))).toBe(24);
    expect(slots.snapshot().reason).toContain("24");
  });

  test("a quota refusal lowers the seats with the reason and they come back after the window", async () => {
    let t = 1_000_000;
    let ok = false;
    const slots = createCloudSlots({
      now: () => t, holdMs: 60_000, everyMs: 3_600_000,
      measure: async () => ok ? { accepted: 12, refusal: null } : { accepted: 3, refusal: "429 usage limit", refusalError: new CloudApiError(429, "usage limit") },
    });
    await slots.measureIfDue();
    expect(slots.slots()).toBe(0);
    expect(slots.snapshot().reason).toContain("limite di uso");
    t += 61_000; ok = true;
    await slots.measureIfDue();
    expect(slots.slots()).toBe(12);
  });

  test("a launch refused for quota holds the seats down", () => {
    const slots = createCloudSlots({ measure: async () => null });
    slots.quotaRefused("usage limit");
    expect(slots.snapshot().holdUntil).not.toBeNull();
  });

  test("quota words are told apart from other failures", () => {
    expect(isQuotaRefusal(new CloudApiError(429, "x"))).toBe(true);
    expect(isQuotaRefusal(new Error("usage limit reached"))).toBe(true);
    expect(isQuotaRefusal(new Error("boom"))).toBe(false);
  });

  test("a drained row stays drained", () => {
    expect(wire(24).slots).toBe(24);
    expect(overflowMachinesFrom({ rows: [{ ...rows[0]!, slots: 0 }], isCloud: () => true, cloudEnabled: true, environmentOk: true, wakeable: false, cloudSlots: 24 })[0]!.slots).toBe(0);
  });
});
