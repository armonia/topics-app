/** @covers TURN-CEILING-01 */
import { describe, expect, test } from "bun:test";
import { createTurnCeiling, turnCeilingDefaults, type TurnCeilingConfig } from "./turn-ceiling";

function rig(config: Partial<TurnCeilingConfig> = {}) {
  const state = { now: 0, active: [] as string[], load: null as number | null };
  const ceiling = createTurnCeiling(
    { now: () => state.now, activeSessions: () => state.active, loadPerCore: () => state.load, setTimer: () => 1, clearTimer: () => {} },
    { ...turnCeilingDefaults(12, {}), ...config },
  );
  return { ceiling, state };
}

describe("turn ceiling", () => {
  test("the ceiling and the group come from the cores; the env overrides the ceiling", () => {
    expect(turnCeilingDefaults(12, {})).toMatchObject({ maxActive: 12, waveSize: 4 });
    expect(turnCeilingDefaults(12, { TOPICS_MAX_ACTIVE_TURNS: "6" }).maxActive).toBe(6);
  });

  test("load per core holds a turn even with places free, unless nothing at all is open", () => {
    const { ceiling, state } = rig();
    state.load = 7.5;
    expect(ceiling.tryAdmit("first")).toBe(true);
    expect(ceiling.tryAdmit("second")).toBe(false);
  });

  test("admissions go out a group per window", () => {
    const { ceiling, state } = rig();
    expect([1, 2, 3, 4, 5].map((i) => ceiling.tryAdmit(`s${i}`))).toEqual([true, true, true, true, false]);
    state.now += 30_000;
    expect(ceiling.tryAdmit("s5")).toBe(true);
  });

  test("an old waiter starts over the ceiling: a parent waiting on its child cannot lock the line", async () => {
    const { ceiling, state } = rig({ maxActive: 1 });
    state.active = ["parent"];
    let went = false;
    void ceiling.admit("child").then(() => { went = true; });
    ceiling.pump();
    await Promise.resolve();
    expect(went).toBe(false);
    state.now += 20 * 60_000;
    ceiling.pump();
    await Promise.resolve();
    expect(went).toBe(true);
  });

  test("a chat in line that starts working because a person wrote leaves the line at once, wherever it stands", async () => {
    const state = { active: ["other"] as string[] };
    const said: [string, boolean][] = [];
    const ceiling = createTurnCeiling(
      { now: () => 0, activeSessions: () => state.active, loadPerCore: () => null, setTimer: () => 1, clearTimer: () => {}, onQueued: (sk, queued) => said.push([sk, queued]) },
      { ...turnCeilingDefaults(12, {}), maxActive: 1 },
    );
    let went = false;
    void ceiling.admit("first");
    void ceiling.admit("written-in").then(() => { went = true; });
    state.active = ["other", "written-in"];
    ceiling.pump();
    await Promise.resolve();
    expect(ceiling.queued()).toEqual(["first"]);
    expect(said.at(-1)).toEqual(["written-in", false]);
    expect(went).toBe(true);
  });

  test("an admission that never opens a turn gives its place back", () => {
    const { ceiling, state } = rig({ maxActive: 2 });
    state.active = ["a"];
    expect(ceiling.tryAdmit("ghost")).toBe(true);
    expect(ceiling.full()).not.toBeNull();
    state.now += 61_000;
    expect(ceiling.full()).toBeNull();
  });

  test("a parent whose child waited passes once, over the ceiling and ahead of the line", () => {
    const { ceiling, state } = rig({ maxActive: 1 });
    state.active = ["other"];
    void ceiling.admit("in-line");
    ceiling.credit("parent");
    ceiling.useCredit("parent");
    expect(ceiling.tryAdmit("parent")).toBe(true);
    state.now += 61_000;
    ceiling.useCredit("parent");
    expect(ceiling.tryAdmit("parent")).toBe(false);
  });
});
