/** @covers KANBAN-TURN-CEILING-01 */
import { describe, expect, test } from "bun:test";
import { createTurnSlots, turnSlotsConfig, type TurnSlotsConfig } from "./turn-slots";

function rig(config: Partial<TurnSlotsConfig> = {}) {
  const state = { t: 0, open: new Set<string>(), load: 0 as number | null };
  const slots = createTurnSlots(
    { openSessions: () => state.open, loadPerCore: () => state.load, now: () => state.t },
    { ...turnSlotsConfig(12, {}), pollMs: 60_000, ...config },
  );
  return { state, slots };
}

describe("turn slots", () => {
  test("the ceiling and the group come from the cores", () => {
    expect(turnSlotsConfig(12, {})).toMatchObject({ ceiling: 12, groupSize: 4 });
    expect(turnSlotsConfig(12, { TOPICS_TURN_CEILING: "7" }).ceiling).toBe(7);
  });

  test("with nothing running the first turn starts whatever the load", async () => {
    const { slots, state } = rig();
    state.load = 8;
    expect(await slots.admit("a", "wake")).toEqual({ waitedMs: 0 });
    expect(slots.wouldWait("b")).toBe(true);
  });

  test("a session already working adds nothing", () => {
    const { slots, state } = rig({ ceiling: 1 });
    state.open.add("a");
    expect(slots.wouldWait("a")).toBe(false);
    expect(slots.wouldWait("b")).toBe(true);
  });

  test("an admitted turn counts before its stream opens", async () => {
    const { slots } = rig({ ceiling: 2 });
    await slots.admit("a", "wake");
    await slots.admit("b", "wake");
    expect(slots.running()).toBe(2);
    expect(slots.wouldWait("c")).toBe(true);
  });

  test("a turn that waited too long starts, so no turn can deadlock the line", async () => {
    const { slots, state } = rig({ ceiling: 1, maxWaitMs: 1_000 });
    state.open.add("parent");
    let started = false;
    const child = slots.admit("child", "subagent").then(() => { started = true; });
    slots.pump();
    expect(slots.queued()).toHaveLength(1);
    state.t = 2_000;
    slots.pump();
    await child;
    expect(started).toBe(true);
  });

  test("a cancelled turn leaves the line and says so", async () => {
    const { slots, state } = rig({ ceiling: 1 });
    state.open.add("x");
    const waiting = slots.admit("a", "wake");
    slots.cancel("a");
    expect(await waiting).toMatchObject({ cancelled: true });
    expect(slots.queued()).toEqual([]);
  });
});
