/**
 * THE GOVERNOR, with fake signals: what it freezes, when, and what it says.
 *
 * Driven with an injected reading and an injected `signalTree` because the case
 * that matters is "Topics is over its budget", and reproducing that for real
 * would mean saturating the machine the suite is running on. What is NOT faked
 * is the registry: the entries are the same ones the check runner writes.
 *
 * @covers KANBAN-75
 */
import { describe, expect, it, afterEach } from "bun:test";
import {
  FROZEN_NOTE,
  _resetFreezableRuns,
  activeFrozenCheckCount,
  activeFrozenCount,
  createBudgetGovernor,
  BUDGET_FREEZE_MAX_MS,
  freezableRuns,
  registerFreezableRun,
  setActiveBudgetGovernor,
  signalProcessTree,
  type FreezableRun,
} from "./budget-governor";
import { type HeatRow } from "../../scripts/lib/usage/heat-jobs";
import { heatRows } from "../boot/machine-heat-wiring";
import { readProcessStates, readProcessTable } from "../lib/process-snapshot";

afterEach(() => { _resetFreezableRuns(); });

/** Every pid these tests use, busy: who is light is the last two groups' subject. */
const BUSY: HeatRow[] = Array.from({ length: 300 }, (_, i) => ({ pid: i + 1, ppid: 0, command: "busy", cpuPct: 100 }));

function harness(reading: { used: number; budget: number } | null, agentCommands?: () => Promise<FreezableRun[]>, rows: () => HeatRow[] = () => BUSY) {
  const signals: string[] = [];
  const logs: string[] = [];
  const notes: { taskId: string; text: string }[] = [];
  const box = { reading };
  const governor = createBudgetGovernor({
    read: () => box.reading,
    signalTree: async (pid, sig) => { signals.push(`${sig}:${pid}`); },
    table: () => ({ rows: rows(), launcher: "" }),
    log: (m) => logs.push(m),
    note: (taskId, text) => notes.push({ taskId, text }),
    agentCommands,
  });
  return { governor, signals, logs, notes, box };
}

const addRun = (id: string, pid: number, startedAt: number, taskId?: string) => {
  const frozen = { at: 0, thawed: 0 };
  const off = registerFreezableRun({
    id, pid, name: id, taskId, startedAt,
    onFreeze: () => { frozen.at++; },
    onThaw: () => { frozen.thawed++; },
  });
  return { frozen, off };
};

describe("freezing", () => {
  it("one sample over the budget does nothing: a spike is not a state", async () => {
    const h = harness({ used: 12, budget: 9.6 });
    addRun("lint", 100, 1000);
    await h.governor.sampleOnce();
    expect(h.signals).toEqual([]);
    expect(h.governor.frozenCount()).toBe(0);
  });

  it("two in a row freeze the newest run, tell its card, and stop its clock", async () => {
    const h = harness({ used: 12, budget: 9.6 });
    addRun("typecheck", 100, 1000, "task-a");
    const newest = addRun("lint", 200, 2000, "task-b");

    await h.governor.sampleOnce();
    await h.governor.sampleOnce();

    expect(h.signals).toEqual(["SIGSTOP:200"]);
    expect(newest.frozen.at).toBe(1);
    expect(h.governor.frozenCount()).toBe(1);
    expect(h.notes).toEqual([{ taskId: "task-b", text: FROZEN_NOTE }]);
    expect(h.logs.some((l) => l.includes("congelo"))).toBe(true);
  });

  it("one victim per sample, never the whole board at once", async () => {
    const h = harness({ used: 30, budget: 9.6 });
    addRun("c", 3, 500);
    addRun("a", 1, 1000);
    addRun("b", 2, 2000);
    for (let i = 0; i < 6; i++) await h.governor.sampleOnce();
    // Six samples, two freezes: each one needs its own two readings, and the oldest keeps running.
    expect(h.signals).toEqual(["SIGSTOP:2", "SIGSTOP:1"]);
  });

  it("thaws in reverse order once the use is back under the line, and gives the clock back", async () => {
    const h = harness({ used: 30, budget: 9.6 });
    addRun("c", 3, 500);
    const first = addRun("a", 1, 1000);
    const second = addRun("b", 2, 2000);
    for (let i = 0; i < 6; i++) await h.governor.sampleOnce();
    expect(h.governor.frozenCount()).toBe(2);

    h.box.reading = { used: 5, budget: 9.6 };
    await h.governor.sampleOnce();
    await h.governor.sampleOnce();
    expect(h.signals.at(-1)).toBe("SIGCONT:1");
    expect(first.frozen.thawed).toBe(1);
    expect(second.frozen.thawed).toBe(0);
    expect(h.governor.frozenCount()).toBe(1);
  });

  it("a governor that cannot measure freezes nothing", async () => {
    const h = harness(null);
    addRun("lint", 100, 1000);
    await h.governor.sampleOnce();
    await h.governor.sampleOnce();
    expect(h.signals).toEqual([]);
  });

  it("a run that ended on its own is not signalled and leaves the registry", async () => {
    const h = harness({ used: 30, budget: 9.6 });
    const run = addRun("lint", 100, 1000);
    await h.governor.sampleOnce();
    run.off();
    await h.governor.sampleOnce();
    expect(h.signals).toEqual([]);
    expect(freezableRuns()).toHaveLength(0);
  });

  it("thawAll continues everything on the way out: nobody else will", async () => {
    const h = harness({ used: 30, budget: 9.6 });
    addRun("c", 3, 500);
    addRun("a", 1, 1000);
    addRun("b", 2, 2000);
    for (let i = 0; i < 6; i++) await h.governor.sampleOnce();
    await h.governor.thawAll();
    expect(h.signals.filter((s) => s.startsWith("SIGCONT"))).toEqual(["SIGCONT:1", "SIGCONT:2"]);
    expect(h.governor.frozenCount()).toBe(0);
  });
});

describe("review defects", () => {
  it("a run waiting for a gate slot is never the victim: it burns no CPU", async () => {
    const h = harness({ used: 30, budget: 9.6 });
    addRun("busy", 1, 1000);
    const waiting = { id: "waiting", pid: 2, name: "waiting", startedAt: 2000, queued: true };
    registerFreezableRun(waiting);
    await h.governor.sampleOnce();
    await h.governor.sampleOnce();
    expect(h.signals).toEqual(["SIGSTOP:1"]);
  });

  it("the card gets one note per run, however many times it is frozen", async () => {
    const h = harness({ used: 30, budget: 9.6 });
    addRun("a", 1, 1000, "task-a");
    await h.governor.sampleOnce(); await h.governor.sampleOnce();
    h.box.reading = { used: 1, budget: 9.6 };
    await h.governor.sampleOnce(); await h.governor.sampleOnce();
    h.box.reading = { used: 30, budget: 9.6 };
    await h.governor.sampleOnce(); await h.governor.sampleOnce();
    expect(h.signals).toEqual(["SIGSTOP:1", "SIGCONT:1", "SIGSTOP:1"]);
    expect(h.notes).toHaveLength(1);
  });

  it("a run frozen past the cap is continued even if the load never drops, and not frozen again", async () => {
    const h = harness({ used: 30, budget: 0.0001 });
    addRun("a", 1, 1000);
    await h.governor.sampleOnce(); await h.governor.sampleOnce();
    expect(h.governor.frozenCount()).toBe(1);
    const real = Date.now;
    Date.now = () => real() + BUDGET_FREEZE_MAX_MS + 1000;
    try {
      await h.governor.sampleOnce();
    } finally { Date.now = real; }
    expect(h.signals.at(-1)).toBe("SIGCONT:1");
    expect(h.governor.frozenCount()).toBe(0);
    await h.governor.sampleOnce(); await h.governor.sampleOnce(); await h.governor.sampleOnce();
    expect(h.signals.filter((x) => x.startsWith("SIGSTOP"))).toHaveLength(1);
  });
});

/** [28] The gates run inside the agents' own tree: the server's registry is empty, and the governor still has to act. */
describe("the commands the agents run in their own tree", () => {
  const command = (pid: number, startedAt: number, extra: Partial<FreezableRun> = {}): FreezableRun =>
    ({ id: `cmd:${pid}`, pid, name: `gate-${pid}`, startedAt, ...extra });

  it("with no server check alive, the newest command is frozen: the first ones finish", async () => {
    const live = [command(10, 1000), command(20, 2000)];
    const h = harness({ used: 12, budget: 9.6 }, async () => live);
    await h.governor.sampleOnce();
    await h.governor.sampleOnce();
    expect(h.signals).toEqual(["SIGSTOP:20"]);
    expect(h.governor.frozenIds()).toEqual(["cmd:20"]);
  });

  it("a frozen command of a chat does not hold the queue of the cards, a frozen check does", async () => {
    const live = [command(10, 1000), command(20, 2000)];
    const h = harness({ used: 12, budget: 9.6 }, async () => live);
    setActiveBudgetGovernor(h.governor);
    try {
      await h.governor.sampleOnce();
      await h.governor.sampleOnce();
      expect(activeFrozenCount()).toBe(1);
      expect(activeFrozenCheckCount()).toBe(0);
      addRun("typecheck", 5, 1000);
      await h.governor.sampleOnce();
      await h.governor.sampleOnce();
      expect(h.governor.frozenIds()).toContain("typecheck");
      expect(activeFrozenCheckCount()).toBe(1);
    } finally { setActiveBudgetGovernor(null); }
  });

  it("a server check goes before an agent command, even a newer command", async () => {
    addRun("typecheck", 5, 1000);
    const h = harness({ used: 12, budget: 9.6 }, async () => [command(30, 9000)]);
    await h.governor.sampleOnce();
    await h.governor.sampleOnce();
    expect(h.signals).toEqual(["SIGSTOP:5"]);
  });

  it("gives the command its own clock back, tells its card, and thaws it when the load drops", async () => {
    const hooks = { frozen: 0, thawed: 0 };
    const live = [command(20, 2000, { taskId: "task-z", onFreeze: () => { hooks.frozen++; }, onThaw: () => { hooks.thawed++; } })];
    const h = harness({ used: 12, budget: 9.6 }, async () => live);
    await h.governor.sampleOnce();
    await h.governor.sampleOnce();
    expect(hooks).toEqual({ frozen: 1, thawed: 0 });
    expect(h.notes).toEqual([{ taskId: "task-z", text: FROZEN_NOTE }]);
    h.box.reading = { used: 3, budget: 9.6 };
    await h.governor.sampleOnce();
    await h.governor.sampleOnce();
    expect(h.signals).toEqual(["SIGSTOP:20", "SIGCONT:20"]);
    expect(hooks.thawed).toBe(1);
  });

  it("is not even asked while the machine is within budget", async () => {
    let asked = 0;
    const h = harness({ used: 3, budget: 9.6 }, async () => { asked++; return [command(10, 1)]; });
    await h.governor.sampleOnce();
    await h.governor.sampleOnce();
    expect(asked).toBe(0);
  });

  it("a screen that doubts (fewer commands, or an error) never leaves a frozen command stopped", async () => {
    let answer: FreezableRun[] | Error = [command(20, 2000)];
    const h = harness({ used: 12, budget: 9.6 }, async () => { if (answer instanceof Error) throw answer; return answer; });
    await h.governor.sampleOnce();
    await h.governor.sampleOnce();
    expect(h.governor.frozenIds()).toEqual(["cmd:20"]);
    answer = [];
    await h.governor.sampleOnce();
    expect(h.governor.frozenIds()).toEqual(["cmd:20"]);
    answer = new Error("ps mute");
    h.box.reading = { used: 3, budget: 9.6 };
    await h.governor.sampleOnce();
    await h.governor.sampleOnce();
    expect(h.signals).toEqual(["SIGSTOP:20", "SIGCONT:20"]);
  });

  it("a command frozen for the second time, which makes it immune, is still thawed by the plan", async () => {
    const h = harness({ used: 12, budget: 9.6 }, async () => [command(20, 2000)]);
    const samples = async (reading: { used: number; budget: number }) => {
      h.box.reading = reading;
      await h.governor.sampleOnce();
      await h.governor.sampleOnce();
    };
    await samples({ used: 12, budget: 9.6 });
    await samples({ used: 3, budget: 9.6 });
    await samples({ used: 12, budget: 9.6 });
    await samples({ used: 3, budget: 9.6 });
    expect(h.signals).toEqual(["SIGSTOP:20", "SIGCONT:20", "SIGSTOP:20", "SIGCONT:20"]);
    expect(h.governor.frozenCount()).toBe(0);
  });

  it("thawAll continues a frozen command on the way out", async () => {
    const h = harness({ used: 12, budget: 9.6 }, async () => [command(20, 2000)]);
    await h.governor.sampleOnce();
    await h.governor.sampleOnce();
    await h.governor.thawAll();
    expect(h.signals).toEqual(["SIGSTOP:20", "SIGCONT:20"]);
  });
});

describe("the ledger: nothing is stopped unless it is on disk first", () => {
  function withLedger(failRecord = false) {
    const events: string[] = [];
    const governor = createBudgetGovernor({
      read: () => ({ used: 12, budget: 9.6 }),
      signalTree: async (pid, sig) => { events.push(`${sig}:${pid}`); },
      table: () => ({ rows: BUSY, launcher: "" }),
      log: () => {},
      record: async (id, pid) => { if (failRecord) throw new Error("disk"); events.push(`record:${id}:${pid}`); },
      release: (id) => { events.push(`release:${id}`); },
    });
    return { governor, events };
  }

  it("records before the SIGSTOP and releases after the SIGCONT", async () => {
    const h = withLedger();
    addRun("typecheck", 100, 1000);
    addRun("lint", 200, 2000);
    await h.governor.sampleOnce();
    await h.governor.sampleOnce();
    expect(h.events).toEqual(["record:lint:200", "SIGSTOP:200"]);
    await h.governor.thawAll();
    expect(h.events.slice(2)).toEqual(["SIGCONT:200", "release:lint"]);
  });

  it("does not stop a tree it could not record", async () => {
    const h = withLedger(true);
    addRun("typecheck", 100, 1000);
    addRun("lint", 200, 2000);
    await h.governor.sampleOnce();
    await h.governor.sampleOnce();
    expect(h.events).toEqual([]);
  });
});

describe("the oldest keeps running", () => {
  it("with two commands over the budget only the newest is ever frozen", async () => {
    const h = harness({ used: 10, budget: 5 });
    addRun("old", 1, 1000);
    addRun("new", 2, 2000);
    for (let i = 0; i < 8; i++) await h.governor.sampleOnce();
    expect(h.signals).toEqual(["SIGSTOP:2"]);
  });
});

// @covers TURN-CEILING-06
describe("the budget stops only what loads this computer", () => {
  const row = (pid: number, command: string, cpuPct: number): HeatRow => ({ pid, ppid: 1, command, cpuPct });
  /** The commands as the screen lists them, unweighed; the higher pid is the newer. */
  function spending(rows: HeatRow[]) {
    const h = harness({ used: 12, budget: 9.6 }, async () => rows.map((r) => ({ id: `cmd:${r.pid}`, pid: r.pid, name: r.command, startedAt: r.pid })), () => rows);
    const sample = async (times: number) => { for (let i = 0; i < times; i++) await h.governor.sampleOnce(); };
    return { ...h, sample };
  }

  it("stops the command that weighs, not the wait started after it", async () => {
    const h = spending([row(10, "swift build", 160), row(20, "sleep 600", 0), row(30, "offload -- make", 80)]);
    await h.sample(8);
    expect(h.signals).toEqual(["SIGSTOP:10"]);
  });

  it("stops nothing when every command is light", async () => {
    const h = spending([row(10, "tail -2 log", 0), row(20, "sleep 600", 0), row(30, "ssh pc make", 3)]);
    await h.sample(8);
    expect(h.signals).toEqual([]);
  });

  it("continues a stopped command, which weighs nothing by then", async () => {
    const rows = [row(10, "swift build", 160)];
    const h = spending(rows);
    await h.sample(4);
    rows[0]!.cpuPct = 0;
    await h.sample(1);
    expect(h.governor.frozenIds()).toEqual(["cmd:10"]);
    h.box.reading = { used: 1, budget: 9.6 };
    await h.sample(3);
    expect(h.signals).toEqual(["SIGSTOP:10", "SIGCONT:10"]);
  });
});

// @covers TURN-CEILING-06
describe("a card's check is weighed like a command", () => {
  const rows: HeatRow[] = [
    { pid: 10, ppid: 1, command: "swift build", cpuPct: 400 },
    { pid: 20, ppid: 1, command: "bun run scripts/wait-for-slot.ts", cpuPct: 0 },
  ];

  it("a check that loads nothing is not stopped beside a heavy build", async () => {
    const h = harness({ used: 30, budget: 9.6 }, undefined, () => rows);
    addRun("build", 10, 1000);
    addRun("idle", 20, 2000);
    for (let i = 0; i < 8; i++) await h.governor.sampleOnce();
    expect(h.signals).toEqual(["SIGSTOP:10"]);
  });

  it("with no table to weigh with, nothing new is stopped", async () => {
    const signals: string[] = [];
    const governor = createBudgetGovernor({
      read: () => ({ used: 30, budget: 9.6 }),
      signalTree: async (pid, sig) => { signals.push(`${sig}:${pid}`); },
      table: () => null,
      log: () => {},
    });
    addRun("build", 10, 1000);
    for (let i = 0; i < 4; i++) await governor.sampleOnce();
    expect(signals).toEqual([]);
  });
});

// @covers TURN-CEILING-06
describe("a check whose root dies while stopped", () => {
  it("has what was recorded for it continued at once", async () => {
    const released: string[] = [];
    const governor = createBudgetGovernor({
      read: () => ({ used: 30, budget: 9.6 }),
      signalTree: async () => {},
      table: () => ({ rows: BUSY, launcher: "" }),
      log: () => {},
      record: async () => {},
      release: (id) => { released.push(id); },
    });
    const run = addRun("lint", 100, 1000);
    await governor.sampleOnce();
    await governor.sampleOnce();
    expect(governor.frozenIds()).toEqual(["lint"]);
    run.off();
    await governor.sampleOnce();
    expect(released).toEqual(["lint"]);
    expect(governor.frozenIds()).toEqual([]);
  });
});

// @covers TURN-CEILING-06
describe.skipIf(process.platform === "win32")("a build left in the group by a subshell, with real processes", () => {
  it("weighs on its command and is stopped with it", async () => {
    // The subshell exits at once: the loop is reparented to init and keeps the command's group.
    const shell = Bun.spawn(["/bin/sh", "-c", "(sh -c 'while :; do :; done' &); sleep 30"], { detached: true, stdout: "ignore", stderr: "ignore" });
    try {
      let orphan: number | undefined;
      for (let i = 0; i < 100 && orphan === undefined; i++) {
        await Bun.sleep(20);
        const now = (await readProcessTable())!;
        // Reparented: its parent is no longer a process of the group.
        orphan = now.find((r) => r.pid !== shell.pid && r.pgid === shell.pid && r.command.includes("while")
          && !now.some((p) => p.pid === r.ppid && p.pgid === shell.pid))?.pid;
      }
      expect(orphan, "no child reparented").toBeDefined();
      const table = (await readProcessTable())!;
      // The real rows, groups included; only the CPU is stated.
      const rows = heatRows({ at: 0, rows: table as never, instantCpu: (r) => (r.pid === orphan ? 100 : 0), ticks: null, probed: null, gone: { server: 0, agents: 0 } });
      const governor = createBudgetGovernor({
        read: () => ({ used: 30, budget: 9.6 }),
        signalTree: signalProcessTree,
        table: () => ({ rows, launcher: "" }),
        agentCommands: async () => [{ id: `cmd:${shell.pid}`, pid: shell.pid, name: "build", startedAt: 0 }],
        log: () => {},
      });
      await governor.sampleOnce();
      await governor.sampleOnce();
      expect((await readProcessStates([orphan!]))!.get(orphan!)).toStartWith("T");
    } finally {
      for (const sig of ["SIGCONT", "SIGKILL"] as const) { try { process.kill(-shell.pid, sig); } catch { /* gone */ } }
    }
  });
});
