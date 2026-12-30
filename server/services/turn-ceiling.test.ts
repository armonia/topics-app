/** @covers TURN-CEILING-01 */
import { describe, expect, test } from "bun:test";
import { createTurnCeiling, turnCeilingDefaults, type HeatReading, type TurnCeilingConfig } from "./turn-ceiling";

function rig(config: Partial<TurnCeilingConfig> = {}) {
  const state = { now: 0, active: [] as string[], load: null as number | null, heat: { cpuPct: null, busy: false, atLimit: null } as HeatReading, people: [] as string[], started: [] as string[], cut: [] as string[] };
  const ceiling = createTurnCeiling(
    { now: () => state.now, activeSessions: () => state.active, loadPerCore: () => state.load, heat: () => state.heat, personWaits: (sk) => state.people.includes(sk), resumesCut: (sk) => state.cut.includes(sk), onQueued: (sk, queued) => { if (!queued) state.started.push(sk); }, setTimer: () => 1, clearTimer: () => {} },
    { ...turnCeilingDefaults(12, {}), ...config },
  );
  return { ceiling, state };
}

describe("turn ceiling", () => {
  test("the ceiling and the group come from the cores; the env overrides the ceiling", () => {
    expect(turnCeilingDefaults(12, {})).toMatchObject({ maxActive: 12, mostActive: 24, waveSize: 4 });
    expect(turnCeilingDefaults(12, { TOPICS_MAX_ACTIVE_TURNS: "6" })).toMatchObject({ maxActive: 6, mostActive: 6 });
  });

  test("a full machine holds a turn even with places free, unless nothing at all is open", () => {
    const { ceiling, state } = rig();
    state.load = 7.5;
    state.heat = { cpuPct: 99, busy: false, atLimit: null };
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
    const { ceiling, state } = rig({ maxActive: 1, mostActive: 1 });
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
      { ...turnCeilingDefaults(12, {}), maxActive: 1, mostActive: 1 },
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
    const { ceiling, state } = rig({ maxActive: 2, mostActive: 2 });
    state.active = ["a"];
    expect(ceiling.tryAdmit("ghost")).toBe(true);
    expect(ceiling.full()).not.toBeNull();
    state.now += 61_000;
    expect(ceiling.full()).toBeNull();
  });

  test("a parent whose child waited passes once, over the ceiling and ahead of the line", () => {
    const { ceiling, state } = rig({ maxActive: 1, mostActive: 1 });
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

/**
 * The night of 30/12: the load stood between 1.8 and 2.1 per core with a third of the CPU free, and 75 turns of 79
 * started only because they were overdue.
 *
 * @covers TURN-CEILING-07
 */
describe("a busy night", () => {
  function busyNight() {
    const made = rig();
    made.state.active = ["person"];
    made.state.load = 1.9;
    made.state.heat = { cpuPct: 70, busy: true, atLimit: null };
    /** Two seconds at a time, as the poll looks at the line. */
    const pass = (ms: number) => { for (let t = 0; t < ms; t += 2_000) { made.state.now += 2_000; made.ceiling.pump(); } };
    return { ...made, pass };
  }

  test("with CPU free the line moves one at a time, everybody within three minutes", () => {
    const { ceiling, state, pass } = busyNight();
    expect(ceiling.tryAdmit("first")).toBe(true);
    for (let n = 0; n < 8; n++) void ceiling.admit(`s${n}`);
    expect(ceiling.queued()).toHaveLength(8);
    for (let started = 1; started <= 8; started++) {
      pass(18_000);
      expect(state.started).toHaveLength(started - 1);
      pass(2_000);
      expect(state.started).toHaveLength(started);
    }
    expect(state.now).toBeLessThanOrEqual(3 * 60_000);
  });

  test("a full CPU, or memory at its limit, stops the line", () => {
    for (const full of [{ cpuPct: 100, busy: false, atLimit: null }, { cpuPct: 40, busy: true, atLimit: "memory" }]) {
      const { ceiling, state, pass } = busyNight();
      const room = state.heat;
      state.heat = full;
      void ceiling.admit("woken");
      pass(19 * 60_000);
      expect(state.started).toEqual([]);
      state.heat = room;
      pass(2_000);
      expect(state.started).toEqual(["woken"]);
    }
  });

  test("a machine nobody can measure lets turns through", () => {
    const { ceiling, state, pass } = busyNight();
    state.heat = { cpuPct: null, busy: false, atLimit: null };
    expect(ceiling.tryAdmit("first")).toBe(true);
    void ceiling.admit("second");
    pass(20_000);
    expect(state.started).toEqual(["second"]);
  });

  test("two that wake together start one at a time", () => {
    const { ceiling } = busyNight();
    expect(["a", "b"].map((sk) => ceiling.tryAdmit(sk))).toEqual([true, false]);
  });

  test("who has a person waiting goes first, but never ahead of an overdue one", () => {
    const { ceiling, state, pass } = busyNight();
    state.people = ["asked", "asked-later"];
    ceiling.tryAdmit("first");
    for (const sk of ["old", "older-than-nobody", "asked", "asked-later"]) { void ceiling.admit(sk); state.now++; }
    pass(80_000);
    expect(state.started).toEqual(["asked", "asked-later", "old", "older-than-nobody"]);

    const full = busyNight();
    full.state.heat.cpuPct = 100;
    full.state.people = ["asked"];
    void full.ceiling.admit("old");
    full.state.now += 60_000;
    void full.ceiling.admit("asked");
    full.pass(19 * 60_000);
    expect(full.state.started).toEqual(["old"]);
  });

  test("the overdue ones start one at a time on a full machine", () => {
    const { ceiling, state, pass } = busyNight();
    state.heat.cpuPct = 100;
    for (let n = 0; n < 6; n++) { void ceiling.admit(`s${n}`); state.now++; }
    state.now += 20 * 60_000;
    ceiling.pump();
    expect(state.started).toEqual(["s0"]);
    pass(18_000);
    expect(state.started).toEqual(["s0"]);
    pass(2_000);
    expect(state.started).toEqual(["s0", "s1"]);
  });
});

/**
 * A mark left behind came back after a restart as a wait long overdue, and went ahead of everybody.
 *
 * @covers TURN-CEILING-07
 */
test("a chat that leaves the line because it works leaves no mark", () => {
  const active = ["other"];
  const marks = new Map<string, number>();
  const ceiling = createTurnCeiling(
    { now: () => 0, activeSessions: () => active, loadPerCore: () => null, setTimer: () => 1, clearTimer: () => {}, lineMarks: { all: () => [...marks], put: (sk, since) => { marks.set(sk, since); }, delete: (sk) => { marks.delete(sk); } } },
    { ...turnCeilingDefaults(12, {}), maxActive: 1, mostActive: 1 },
  );
  void ceiling.admit("written-in");
  expect([...marks.keys()]).toEqual(["written-in"]);
  active.push("written-in");
  ceiling.pump();
  expect([...marks.keys()]).toEqual([]);
});

/** @covers TURN-CEILING-10 */
describe("the resume of a cut chat", () => {
  test("on a full machine it starts within two minutes, the others stay in line, and many cuts come back one at a time", () => {
    const { ceiling, state } = rig({ maxActive: 2, mostActive: 2 });
    state.active = ["a", "b"];
    state.cut = ["cut-1", "cut-2"];
    for (const sk of ["other", "cut-1", "cut-2"]) void ceiling.admit(sk);
    state.now = 59_000;
    ceiling.pump();
    expect(state.started).toEqual([]);
    state.now = 60_000;
    ceiling.pump();
    expect(state.started).toEqual(["cut-1"]);
    state.now = 120_000;
    ceiling.pump();
    expect(state.started).toEqual(["cut-1", "cut-2"]);
    expect(ceiling.queued()).toEqual(["other"]);
  });

  test("memory at its limit and the resume ceiling hold it too", () => {
    const { ceiling, state } = rig();
    state.cut = ["cut"];
    state.active = Array.from({ length: 28 }, (_, i) => `open-${i}`);
    void ceiling.admit("cut");
    state.now = 60_000;
    ceiling.pump();
    expect(state.started).toEqual([]);
    state.active = state.active.slice(1);
    state.heat = { cpuPct: null, busy: false, atLimit: "the computer is out of memory" };
    ceiling.pump();
    expect(state.started).toEqual([]);
    state.heat = { cpuPct: 99, busy: false, atLimit: null };
    ceiling.pump();
    expect(state.started).toEqual(["cut"]);
  });
});
