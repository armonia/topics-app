/** @covers TURN-CEILING-05 */
import { describe, expect, test } from "bun:test";
import { createHeatPriority } from "./heat-priority";
import { setBackgroundTree } from "./low-priority";
import type { LedgerPidRef } from "../services/swap-freeze-ledger";

function rig() {
  const slowed = new Map<number, LedgerPidRef>();
  const state = { starts: new Map([[10, "monday"]]) as Map<number, string> | null, events: [] as string[] };
  const children = new Map([[10, [11]], [11, [12]]]);
  const move = createHeatPriority({
    ledger: {
      slow: (ref) => { slowed.set(ref.pid, ref); },
      unslow: (pid) => { slowed.delete(pid); },
      snapshot: () => ({ v: 1, active: [], counts: [], slowed: [...slowed.values()] }),
    },
    startTimes: async () => state.starts,
    slow: (pid) => { state.events.push(`slow ${pid}`); },
    speedUpTree: (pid) => setBackgroundTree(pid, false, {
      listChildren: async (p) => children.get(p) ?? [],
      apply: (p) => { state.events.push(`speed ${p}`); },
    }),
  });
  return { state, slowed, move };
}

describe("a slowed process gets its speed back", () => {
  test("with everything it started meanwhile", async () => {
    const { state, slowed, move } = rig();
    await move(10, true);
    await move(10, false);
    expect(state.events).toEqual(["slow 10", "speed 10", "speed 11", "speed 12"]);
    expect(slowed.size).toBe(0);
  });

  test("and a stranger that took its pid is not touched", async () => {
    const { state, slowed, move } = rig();
    await move(10, true);
    state.starts = new Map([[10, "tuesday"]]);
    await move(10, false);
    expect(state.events).toEqual(["slow 10"]);
    expect(slowed.size).toBe(0);
  });

  test("and without an answer from ps it stays written down", async () => {
    const { state, slowed, move } = rig();
    await move(10, true);
    state.starts = null;
    await move(10, false);
    expect(state.events).toEqual(["slow 10"]);
    expect(slowed.size).toBe(1);
  });
});
