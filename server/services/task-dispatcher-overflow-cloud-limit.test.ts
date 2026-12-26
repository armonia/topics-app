/**
 * The limit a person sets on the cloud row holds the launches: the lane takes the
 * lower of it and the measured seats; with no limit, every measured seat.
 *
 * @covers MACHINE-83
 */
import { describe, expect, test } from "bun:test";
import { overflowMachinesFrom } from "./dispatch-overflow";
import { CLOUD, harness } from "./task-dispatcher-overflow.harness";

const cloudRow = (chosen: number | null) =>
  overflowMachinesFrom({
    rows: [{ id: CLOUD, name: "Cloud Claude", baseUrl: "claude-cloud://", status: "online", slots: chosen }],
    isCloud: () => true, cloudEnabled: true, environmentOk: true, wakeable: false, cloudSlots: 32,
  })[0]!;

/** 40 cards waiting on the cloud, several rounds: how many sessions were opened. */
async function launched(chosen: number | null): Promise<number> {
  const h = harness({ cloudRow: cloudRow(chosen), floor: false });
  h.svc.setGlobalCap({ auto: false, max: 64 });
  for (let i = 0; i < 40; i++) h.seed(`card-${i}`, { machineId: CLOUD });
  // The lane sends a few cards per round: enough rounds to fill every seat.
  for (let round = 0; round < 12; round++) { await h.tick(); h.advance(60_000); }
  return h.created.length;
}

describe("cloud seats chosen by a person", () => {
  test("32 measured, limit 8: at most 8 sessions", async () => {
    expect(await launched(8)).toBe(8);
  });

  test("32 measured, no limit: 32 sessions", async () => {
    expect(await launched(null)).toBe(32);
  });

  test("the limit lowers the measurement, never raises it, and 0 stays a drain", () => {
    expect(cloudRow(8).slots).toBe(8);
    expect(cloudRow(null).slots).toBe(32);
    expect(cloudRow(0).slots).toBe(0);
  });
});
