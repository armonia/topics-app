/** @covers TURN-CEILING-05, TURN-CEILING-06 */
import { ofPersonalShell } from "./orphan-thaw";
import { describe, expect, test } from "bun:test";
import { agentProcesses, createPersonalShells, heaviest, type HeatRow } from "../../scripts/lib/usage/heat-jobs";
import { heatTargets } from "../lib/heat-targets";
import { heatSignal, heatStuck, heatWait, trHeatIt } from "../../shared/machine-heat-words";
import { CALM_HEAT, type HeatSnapshot } from "../../shared/machine-heat";
import { loadWaitOf } from "../lib/load-wait";
import { createMachineHeat, createOwnShare, judgeHeat, setSharedMachineHeat, type HeatSample, type PausableJob } from "./machine-heat";
import { heatReading } from "../boot/turn-ceiling-wiring";
import { createTurnCeiling, setSharedTurnCeiling, turnCeilingDefaults } from "./turn-ceiling";

const HOT: HeatSample = { cpuPct: 97, gpuPct: null, thermal: null, loadPerCore: 1.2, memoryPressure: false };
const COOL: HeatSample = { cpuPct: 50, gpuPct: 20, thermal: 0, loadPerCore: 0.6, memoryPressure: false };

/** The load of 24/12: a chat's build, a card's test run, a sub-agent's type check, a detached hobby job. */
const ROWS: HeatRow[] = [
  { pid: 100, ppid: 1, command: "bun server.ts", cpuPct: 5 },
  { pid: 200, ppid: 100, command: "claude --resume chat", cpuPct: 3 },
  { pid: 201, ppid: 200, command: "swift build -c release", cpuPct: 160 },
  { pid: 300, ppid: 100, command: "claude --resume card", cpuPct: 3 },
  { pid: 301, ppid: 300, command: "bun test ./server", cpuPct: 90 },
  { pid: 302, ppid: 301, command: "esbuild --service", cpuPct: 40 },
  { pid: 400, ppid: 100, command: "claude --resume sub", cpuPct: 2 },
  { pid: 401, ppid: 400, command: "node /w/app/node_modules/.bin/tsc --noEmit", cpuPct: 100 },
  { pid: 500, ppid: 1, command: "bun /home/me/pawmart/night-queue.ts", cpuPct: 40 },
  // The person's own work, born of no chat and no card: never touched.
  { pid: 900, ppid: 1, command: "cargo build", cpuPct: 60 },
];

function rig() {
  const state = { now: 0, sample: HOT, rows: ROWS, events: [] as string[], history: new Map<string, number[]>(), enabled: true };
  const owners = () => ({
    serverPid: 100,
    // 500 was left detached by a chat: the lineage still names it.
    sessions: new Map([["topic:chat", [200]], ["topic:card", [300]], ["topic:sub", [400]], ["topic:night", [500]]]),
    roots: ["/home/me/pawmart"],
  });
  const job = (id: string, sessionKey: string | null, hobby: boolean, cpuPct: number): PausableJob => ({
    id, name: id, project: null, sessionKey, hobby, cpuPct,
    pause: async () => { state.events.push(`pause ${id}`); },
    resume: async () => { state.events.push(`resume ${id}`); },
  });
  const heat = createMachineHeat({
    now: () => state.now,
    sample: async () => state.sample,
    processes: async () => agentProcesses(state.rows, owners()),
    projectName: (root) => root?.split("/").pop() ?? null,
    efficiency: (pid, on) => { state.events.push(`efficiency ${pid} ${on ? "on" : "off"}`); },
    forget: (pid) => { state.events.push(`forget ${pid}`); },
    pausable: async () => [job("chat-build", "topic:chat", false, 130), job("night-queue", null, true, 40)],
    durations: {
      get: (key) => state.history.get(key) ?? [],
      add: (key, ms) => { state.history.set(key, [...(state.history.get(key) ?? []), ms]); },
    },
    machine: "Mac",
    cores: 12,
    enabled: () => state.enabled,
    heaviest: () => heaviest(state.rows, agentProcesses(state.rows, owners()), 100, { server: 0, agents: 0 }),
  });
  const ceiling = createTurnCeiling(
    { now: () => state.now, activeSessions: () => ["topic:person-before"], loadPerCore: () => null, heat: () => heatReading(heat), setTimer: () => 1, clearTimer: () => {} },
    turnCeilingDefaults(12, {}),
  );
  /** Ten-second beats, as the governor's. */
  const run = async (ms: number) => {
    for (let t = 0; t < ms; t += 10_000) { state.now += 10_000; await heat.tick(); ceiling.pump(); }
  };
  return { state, heat, ceiling, run };
}

describe("machine heat", () => {
  test("the GPU counts: 81% CPU with a busy GPU is hot, the same CPU alone is not", () => {
    expect(judgeHeat({ ...COOL, cpuPct: 81, gpuPct: 50 })).toBe("hot");
    expect(judgeHeat({ ...COOL, cpuPct: 81 })).toBe("between");
    expect(judgeHeat({ ...COOL, cpuPct: 52, gpuPct: 43 })).toBe("cool");
  });

  /** @covers TURN-CEILING-08 */
  test("a small build is not named beside a bigger program", async () => {
    const { state, heat, run } = rig();
    state.rows = [...ROWS, { pid: 700, ppid: 1, command: "/Applications/Helium.app/Contents/MacOS/Helium", cpuPct: 400 }];
    await run(70_000);
    expect(heat.snapshot()).toMatchObject({ level: 1, cause: null, heaviest: { kind: "program", name: "Helium" } });
    state.rows = ROWS;
    await run(10_000);
    expect(heat.snapshot()).toMatchObject({ cause: { kind: "compile" }, heaviest: { kind: "compile", name: "" } });
  });

  /** @covers TURN-CEILING-07 */
  test("the last reading is kept a minute and goes with the switch", async () => {
    const { state, heat, run } = rig();
    expect(heat.reading()).toBeNull();
    await run(10_000);
    expect(heat.reading()?.cpuPct).toBe(97);
    state.now += 60_000;
    expect(heat.reading()).toBeNull();
    await run(10_000);
    state.enabled = false;
    await run(10_000);
    expect(heat.reading()).toBeNull();
  });

  test("a peak of a few seconds does nothing", async () => {
    const { state, heat, run } = rig();
    await run(50_000);
    state.sample = COOL;
    await run(30_000);
    expect(heat.level()).toBe(0);
    expect(state.events).toEqual([]);
  });

  test("remedies go in order, a person starts at once, and everything comes back by itself", async () => {
    const { state, heat, ceiling, run } = rig();
    await run(70_000);
    // 1: compiles only. Not the test run or what it spawned, not the person's own cargo, not the night queue.
    expect(heat.level()).toBe(1);
    expect(state.events).toEqual(["efficiency 201 on", "efficiency 401 on"]);
    expect(ceiling.tryAdmit("topic:wake-early")).toBe(true);

    await run(10_000);
    expect(heat.level()).toBe(2);

    await run(10_000);
    expect(heat.level()).toBe(3);
    let started = false;
    void ceiling.admit("topic:sub-next").then(() => { started = true; });
    await Promise.resolve();
    expect(started).toBe(false);
    // A person's message never asks the ceiling (chat.ts gates self-started turns only).
    expect(state.events.filter((e) => e.startsWith("pause"))).toEqual([]);

    await run(10_000);
    expect(heat.level()).toBe(4);
    expect(state.events.at(-1)).toBe("pause night-queue"); // hobby first, although lighter
    await run(10_000);
    expect(state.events.at(-1)).toBe("pause chat-build");
    expect(heat.snapshot().paused.map((p) => p.name)).toEqual(["night-queue", "chat-build"]);
    expect(heat.snapshot().cause).toEqual({ name: "swift-build", kind: "compile", project: null, sessionKey: "topic:chat" });

    state.sample = COOL;
    await run(10 * 60_000);
    expect(heat.level()).toBe(0);
    expect(started).toBe(true);
    expect(state.events).toContain("resume night-queue");
    expect(state.events).toContain("resume chat-build");
    expect(state.events.slice(-2)).toEqual(["efficiency 201 off", "efficiency 401 off"]);
  });

  test("«Resume now» frees one session's turn and jobs, and they are not taken again", async () => {
    const { state, heat, ceiling, run } = rig();
    await run(2 * 60_000);
    let started = false;
    void ceiling.admit("topic:chat").then(() => { started = true; });
    ceiling.release("topic:chat");
    await heat.resumeSession("topic:chat");
    await Promise.resolve();
    expect(started).toBe(true);
    await run(30_000);
    expect(state.events.filter((e) => e === "pause chat-build")).toHaveLength(1);
    expect(heat.snapshot().paused.map((p) => p.name)).toEqual(["night-queue"]);
  });

  test("an end time comes only from past runs of the same job", async () => {
    const { state, heat, run } = rig();
    await run(2 * 60_000);
    expect(heat.snapshot().resumeAt).toBeNull();
    // The build ends, having taught how long it takes; the next one is estimated from it.
    state.rows = ROWS.filter((r) => r.pid !== 201 && r.pid !== 401);
    await run(10_000);
    state.rows = ROWS.filter((r) => r.pid !== 401).map((r) => (r.pid === 201 ? { ...r, pid: 202 } : r));
    const began = state.now + 10_000;
    await run(10_000);
    const usual = state.history.get("|swift-build")![0]!;
    expect(heat.snapshot().resumeAt).toBe(began + usual);
  });

  test("ten minutes of remedies that are not enough are said once", async () => {
    const { heat, run } = rig();
    await run(10 * 60_000);
    expect(heat.snapshot().stuckSince).toBeNull();
    await run(3 * 60_000);
    const since = heat.snapshot().stuckSince;
    expect(since).not.toBeNull();
    await run(60_000);
    expect(heat.snapshot().stuckSince).toBe(since);
  });

  test("the owner's «pause» stops what weighs until it is calm, and is not asked again", async () => {
    const { state, heat, run } = rig();
    await run(13 * 60_000);
    expect(await heat.choose("pause")).toBe(true);
    expect(heat.snapshot().stuckSince).toBeNull();
    await run(60_000);
    expect(heat.snapshot().stuckSince).toBeNull();
    expect(heat.pausedIds()).toContain("chat-build");
    state.sample = COOL;
    await run(10 * 60_000);
    expect(heat.pausedIds()).toEqual([]);
  });

  test("the owner's «leave» does not take that work again this episode", async () => {
    const { state, heat, run } = rig();
    await run(2 * 60_000);
    expect(await heat.choose("leave")).toBe(false); // nobody was asked yet
    await run(11 * 60_000);
    state.events.length = 0;
    expect(await heat.choose("leave")).toBe(true);
    const before = state.events.filter((e) => e === "pause chat-build").length;
    await run(20 * 60_000);
    expect(state.events.filter((e) => e === "pause chat-build")).toHaveLength(before);
  });
});

describe("one reading out of line changes nothing", () => {
  test("99% with an 84% once a minute still starts the remedies", async () => {
    const { state, heat, run } = rig();
    for (let minute = 0; minute < 10; minute++) {
      state.sample = { ...HOT, cpuPct: 99 };
      await run(50_000);
      state.sample = { ...HOT, cpuPct: 84 };
      await run(10_000);
    }
    expect(heat.level()).toBe(4);
  });

  test("once on, 30% with a 72% every 110 s comes back to calm", async () => {
    const { state, heat, run } = rig();
    await run(3 * 60_000);
    expect(heat.level()).toBe(4);
    for (let round = 0; round < 10; round++) {
      state.sample = { ...COOL, cpuPct: 30 };
      await run(100_000);
      state.sample = { ...COOL, cpuPct: 72 };
      await run(10_000);
    }
    expect(heat.level()).toBe(0);
    expect(heat.pausedIds()).toEqual([]);
  });
});

describe("a load that is not Topics' own", () => {
  test("slows the agents' compiles and makes nothing wait; it waits once the load is ours", async () => {
    const { state, heat, ceiling, run } = rig();
    // The agents hold one core of twelve; the rest of the 97% is the person's.
    state.rows = ROWS.map((r) => ({ ...r, cpuPct: r.pid === 201 ? 100 : 0 }));
    await run(5 * 60_000);
    expect(heat.level()).toBe(1);
    expect(ceiling.tryAdmit("topic:woken")).toBe(true);
    expect(state.events.filter((e) => e.startsWith("pause"))).toEqual([]);

    state.rows = ROWS;
    await run(2 * 60_000);
    expect(heat.level()).toBe(4);
    // What is held stopped reads zero and still counts as ours: pausing must not look like the load left.
    state.rows = ROWS.map((r) => ({ ...r, cpuPct: r.pid === 401 ? 100 : 0 }));
    await run(2 * 60_000);
    expect(heat.level()).toBe(4);
    // Ours are done: what is left is not, so nothing keeps waiting for it. The two
    // held jobs still weigh 14%, above the lower share, until their pause runs out.
    state.rows = [];
    await run(20 * 60_000);
    expect(heat.level()).toBe(1);
    expect(heat.pausedIds()).toEqual([]);
  });
});

describe("the switch in the settings", () => {
  test("off, every remedy is undone and nothing waits", async () => {
    const { state, heat, run } = rig();
    await run(2 * 60_000);
    expect(heat.level()).toBe(4);
    state.enabled = false;
    state.events.length = 0;
    await run(10_000);
    expect(heat.level()).toBe(0);
    expect(heat.snapshot().level).toBe(0);
    expect(heat.pausedIds()).toEqual([]);
    expect(state.events).toContain("efficiency 201 off");
    await run(5 * 60_000);
    expect(heat.level()).toBe(0);
  });
});

describe("a slowed compile that ends", () => {
  test("leaves the books", async () => {
    const { state, run } = rig();
    await run(2 * 60_000);
    state.rows = ROWS.filter((r) => r.pid !== 201);
    await run(10_000);
    expect(state.events).toContain("forget 201");
  });
});

describe("what a person starts in their own terminal", () => {
  const owners = {
    serverPid: 100,
    sessions: new Map([["topic:chat", [200]], ["term:mine", [600]]]),
    personal: new Set(["term:mine"]),
    roots: ["/home/me/app"],
  };

  test("is nobody's but theirs, in a Topics shell or in their own app", () => {
    const rows: HeatRow[] = [
      { pid: 100, ppid: 1, command: "bun server.ts", cpuPct: 1 },
      { pid: 200, ppid: 100, command: "claude --resume chat", cpuPct: 1 },
      { pid: 201, ppid: 200, command: "cargo build", cpuPct: 90 },
      // A shell pane of Topics, under the server like everything Topics opens.
      { pid: 600, ppid: 100, command: "-zsh", cpuPct: 0 },
      { pid: 601, ppid: 600, command: "cargo build", cpuPct: 90 },
      // Their own terminal app, in a project Topics knows.
      { pid: 700, ppid: 1, command: "rustc /home/me/app/src/main.rs", cpuPct: 90 },
    ];
    expect(agentProcesses(rows, owners).map((p) => p.pid).sort()).toEqual([200, 201]);
  });

  test("so no detached job of a `pauseFirst` project skips the screen the commands pass", async () => {
    const rows: HeatRow[] = [
      { pid: 800, ppid: 1, command: "bun /home/me/app/dev-server.ts", cpuPct: 30 },
      { pid: 810, ppid: 1, command: "bun /home/me/app/night-queue.ts", cpuPct: 20 },
    ];
    const processes = agentProcesses(rows, { ...owners, sessions: new Map([["topic:chat", [800, 810]]]) });
    const targets = await heatTargets({
      rows,
      processes,
      commands: [],
      detached: new Map([["topic:chat", [800, 810]]]),
      hobbies: ["/home/me/app"],
      // 800 has somebody connected to it.
      stoppable: async (pid) => pid !== 800,
    });
    expect(targets.map((t) => t.id)).toEqual(["detached:810"]);
  });
});

describe("who does not load the machine is never stopped", () => {
  /** A card's test run keeps the load ours; it is never a candidate itself. */
  const TESTS: HeatRow[] = [
    { pid: 100, ppid: 1, command: "bun server.ts", cpuPct: 1 },
    { pid: 300, ppid: 100, command: "claude --resume card", cpuPct: 1 },
    { pid: 301, ppid: 300, command: "bun test ./server", cpuPct: 600 },
  ];
  /** Waits, and two launches to another machine: one still packing the files here. */
  const WEIGHTLESS: HeatRow[] = [
    { pid: 200, ppid: 100, command: "claude --resume chat", cpuPct: 1 },
    { pid: 210, ppid: 200, command: "sleep 600", cpuPct: 0 },
    { pid: 220, ppid: 200, command: "tail -f build.log", cpuPct: 0 },
    { pid: 230, ppid: 200, command: "scp out.tar node:/tmp", cpuPct: 3 },
    { pid: 240, ppid: 200, command: "/bin/zsh -c offload -- bun run build:client", cpuPct: 0 },
    { pid: 241, ppid: 240, command: "bash /Users/me/bin/offload -- bun run build:client", cpuPct: 0 },
    { pid: 242, ppid: 241, command: "rsync -a ./ node:work", cpuPct: 60 },
    { pid: 250, ppid: 200, command: "python3 /opt/tools/send-away.py --pc", cpuPct: 45 },
  ];
  const HEAVY: HeatRow = { pid: 260, ppid: 200, command: "swift build -c release", cpuPct: 160 };

  function loaded(rows: HeatRow[], commands: number[]) {
    let now = 0;
    const events: string[] = [];
    let table = rows;
    const processes = () => agentProcesses(table, { serverPid: 100, sessions: new Map([["topic:chat", [200]], ["topic:card", [300]]]), roots: [] });
    const heat = createMachineHeat({
      now: () => now,
      sample: async () => HOT,
      processes: async () => processes(),
      projectName: () => null,
      efficiency: () => {},
      cores: 12,
      pausable: async () => (await heatTargets({
        rows: table,
        processes: processes(),
        commands: commands.filter((pid) => table.some((r) => r.pid === pid)).map((pid) => ({ id: `cmd:${pid}`, pid, name: "command", startedAt: 0 })),
        detached: new Map(),
        hobbies: [],
        launcher: "send-away",
        stoppable: async () => true,
      })).map(({ run, ...job }) => ({
        ...job,
        pause: async () => { events.push(`pause ${run.id}`); },
        resume: async () => { events.push(`resume ${run.id}`); },
      })),
      durations: { get: () => [], add: () => {} },
      machine: "Mac",
    });
    const run = async (ms: number) => {
      for (let t = 0; t < ms; t += 10_000) { now += 10_000; await heat.tick(); }
    };
    return { heat, events, run, set: (next: HeatRow[]) => { table = next; } };
  }

  test("waits and launches to another machine run through, at every level, even as the only candidates", async () => {
    const { heat, events, run } = loaded([...TESTS, ...WEIGHTLESS], [210, 220, 230, 240, 250]);
    await run(13 * 60_000);
    expect(heat.level()).toBe(4);
    expect(events).toEqual([]);
    expect(heat.snapshot().paused).toEqual([]);
    // Nor by the owner's choice: what weighs most is the test run, and no wait stands in for it.
    expect(await heat.choose("pause")).toBe(false);
    expect(events).toEqual([]);
  });

  test("what really weighs is stopped, and nothing else", async () => {
    const { heat, events, run } = loaded([...TESTS, ...WEIGHTLESS, HEAVY], [210, 220, 230, 240, 250, 260]);
    await run(3 * 60_000);
    expect(events).toEqual(["pause cmd:260"]);
    expect(heat.pausedIds()).toEqual(["cmd:260"]);
  });

  test("the weight of a launch is elsewhere, what runs beside it is still local", async () => {
    const rows: HeatRow[] = [
      { pid: 200, ppid: 100, command: "claude --resume chat", cpuPct: 1 },
      // One shell running a launch and a local build side by side.
      { pid: 210, ppid: 200, command: "/bin/bash -c offload -- make & cargo build", cpuPct: 0 },
      { pid: 211, ppid: 210, command: "bash /Users/me/bin/offload.sh -- make", cpuPct: 0 },
      { pid: 212, ppid: 211, command: "ssh pc make", cpuPct: 25 },
      { pid: 213, ppid: 210, command: "cargo build", cpuPct: 90 },
    ];
    const [job] = await heatTargets({
      rows,
      processes: agentProcesses(rows, { serverPid: 100, sessions: new Map([["topic:chat", [200]]]), roots: [] }),
      commands: [{ id: "cmd:210", pid: 210, name: "command", startedAt: 0 }],
      detached: new Map(),
      hobbies: [],
      stoppable: async () => true,
    });
    expect(job!.cpuPct).toBe(90);
  });
});

describe("the words of a hot computer", () => {
  const NOW = 1_000_000_000;
  const hot: HeatSnapshot = { ...CALM_HEAT, level: 3, machine: "Mac", since: NOW - 12 * 60_000, resumeAt: NOW + 4 * 60_000, cause: { name: "swift-build", kind: "compile", project: "arm-tracker", sessionKey: null } };

  test("cause and time, only the cause without an estimate, neither when the cause is unknown", () => {
    expect(heatSignal(hot, NOW, trHeatIt)).toBe("Mac carico · compilazione · ~4 min");
    expect(heatWait(hot, NOW, trHeatIt)).toBe("Aspetta la compilazione · ~4 min");
    expect(heatSignal({ ...hot, resumeAt: null }, NOW, trHeatIt)).toBe("Mac carico · compilazione");
    // Past its estimate the number goes away, it does not read «~0».
    expect(heatWait({ ...hot, resumeAt: NOW - 1 }, NOW, trHeatIt)).toBe("Aspetta la compilazione");
    expect(heatSignal({ ...hot, cause: null }, NOW, trHeatIt)).toBe("Mac carico · ~4 min");
    expect(heatStuck(hot, NOW, trHeatIt)).toBe("Mac carico da 12 minuti. Pesa swift-build di arm-tracker.");
  });
});

describe("a sub-agent held for load", () => {
  test("is told to its parent as held, with the reason, and not to restart it", async () => {
    const { heat, ceiling, run } = rig();
    setSharedMachineHeat(heat);
    setSharedTurnCeiling(ceiling);
    try {
      await run(2 * 60_000);
      void ceiling.admit("topic:sub-next");
      expect(loadWaitOf("topic:sub-next")).toContain("do not stop or restart it");
      expect(loadWaitOf("topic:chat")).toContain("its command is paused because the computer is too hot");
      expect(loadWaitOf("topic:other")).toBeNull();
    } finally {
      setSharedMachineHeat(null);
      setSharedTurnCeiling(null);
    }
  });
});

describe("a build that heats the computer by itself", () => {
  test("is paused at most once, and ten minutes of work end within twenty-six", async () => {
    const work = 10 * 60_000;
    let done = 0;
    let stopped = false;
    let now = 0;
    let pauses = 0;
    const heat = createMachineHeat({
      now: () => now,
      sample: async () => ({ ...COOL, cpuPct: done < work && !stopped ? 98 : 10 }),
      processes: async () => (done < work
        ? [{ pid: 201, command: "cargo build", name: "cargo-build", kind: "compile", cpuPct: stopped ? 0 : 88 * 12, sessionKey: "topic:chat", root: null }]
        : []),
      projectName: () => null,
      efficiency: () => {},
      cores: 12,
      pausable: async () => (done < work ? [{
        id: "cmd:201", name: "cargo-build", project: null, sessionKey: "topic:chat", hobby: false, cpuPct: 88 * 12,
        pause: async () => { stopped = true; pauses++; },
        resume: async () => { stopped = false; },
      }] : []),
      durations: { get: () => [], add: () => {} },
      machine: "Mac",
    });
    let endedAt: number | null = null;
    while (now < 60 * 60_000 && endedAt === null) {
      now += 10_000;
      if (!stopped) done += 10_000;
      await heat.tick();
      if (done >= work) endedAt = now;
    }
    expect(pauses).toBeLessThanOrEqual(1);
    expect(endedAt).not.toBeNull();
    expect(endedAt!).toBeLessThanOrEqual(26 * 60_000);
  });
});

describe("a share of Topics that swings", () => {
  test("does not make the level swing with it", async () => {
    const { state, heat, run } = rig();
    const share = (pct: number) => ROWS.map((r) => ({ ...r, cpuPct: r.pid === 201 ? pct * 12 : 0 }));
    let changes = 0;
    let last = heat.level();
    for (let t = 0; t < 60 * 60_000; t += 10_000) {
      state.rows = share(Math.floor(t / 40_000) % 2 ? 35 : 3);
      await run(10_000);
      if (heat.level() !== last) changes++;
      last = heat.level();
    }
    expect(changes).toBeLessThanOrEqual(4);
  });

  test("goes up at 20% and comes down only after two minutes under 10%", () => {
    const own = createOwnShare();
    expect(own.judge(19, 0)).toBe(false);
    expect(own.judge(20, 10_000)).toBe(true);
    expect(own.judge(12, 10 * 60_000)).toBe(true);
    expect(own.judge(9, 11 * 60_000)).toBe(true);
    expect(own.judge(9, 13 * 60_000 - 1)).toBe(true);
    expect(own.judge(9, 13 * 60_000)).toBe(false);
    expect(own.judge(15, 14 * 60_000)).toBe(false);
  });
});

describe("a build left behind by a shell a person has closed", () => {
  test("is never touched", async () => {
    let open = true;
    const personal = createPersonalShells(() => ({
      terminals: open ? [{ id: "term:mine", parentSessionKey: null }] : [],
      agents: [],
    }));
    const rows: HeatRow[] = [
      { pid: 100, ppid: 1, command: "bun server.ts", cpuPct: 1 },
      // `nohup cargo build &`: reparented to init, still on that shell's account.
      { pid: 601, ppid: 1, command: "cargo build", cpuPct: 1100 },
    ];
    const touched: string[] = [];
    let now = 0;
    const heat = createMachineHeat({
      now: () => now,
      sample: async () => HOT,
      processes: async () => agentProcesses(rows, { serverPid: 100, sessions: new Map([["term:mine", [601]]]), personal: personal(), roots: [] }),
      projectName: () => null,
      efficiency: (pid) => { touched.push(`efficiency ${pid}`); },
      cores: 12,
      pausable: async () => [],
      durations: { get: () => [], add: () => {} },
      machine: "Mac",
    });
    personal(); // seen while open
    open = false;
    for (let t = 0; t < 5 * 60_000; t += 10_000) { now += 10_000; await heat.tick(); }
    expect(touched).toEqual([]);
  });

  test("an agent's terminal listed before its CLI is known does not stay a person's", () => {
    let agents: string[] = [];
    const personal = createPersonalShells(() => ({ terminals: [{ id: "term:a", parentSessionKey: null }], agents }));
    personal();
    agents = ["term:a"];
    expect(personal().has("term:a")).toBe(false);
  });
});

// @covers TURN-CEILING-06
describe("a build a subshell left in its command's group", () => {
  /** The agent's command waits; what it started through a subshell is init's child by now. */
  const rows = (command: string): HeatRow[] => [
    { pid: 100, ppid: 1, pgid: 100, command: "bun server.ts", cpuPct: 1 },
    { pid: 200, ppid: 100, pgid: 200, command: "claude --resume chat", cpuPct: 1 },
    { pid: 210, ppid: 200, pgid: 210, command: "/bin/zsh -c (make &); sleep 600", cpuPct: 0 },
    { pid: 211, ppid: 210, pgid: 210, command: "sleep 600", cpuPct: 0 },
    { pid: 212, ppid: 1, pgid: 210, command, cpuPct: 300 },
  ];
  const targets = (table: HeatRow[]) => heatTargets({
    rows: table,
    processes: agentProcesses(table, { serverPid: 100, sessions: new Map([["topic:chat", [200]]]), roots: [] }),
    commands: [{ id: "cmd:210", pid: 210, name: "command", startedAt: 0 }],
    detached: new Map(),
    hobbies: [],
    stoppable: async () => true,
  });

  test("weighs on the job, under its own name", async () => {
    const [job] = await targets(rows("cargo build"));
    expect(job).toMatchObject({ name: "cargo", cpuPct: 300, sessionKey: "topic:chat" });
  });

  test("and a test run among them still keeps the job from being paused", async () => {
    expect(await targets(rows("bun test ./server"))).toEqual([]);
  });
});

// @covers TURN-CEILING-06
describe("a terminal of a person where an agent's CLI starts afterwards", () => {
  test("what the person had left running stays theirs; what the CLI starts is the agent's", () => {
    let cli = false;
    const table = [
      { pid: 600, ppid: 100, command: "-zsh" },
      { pid: 601, ppid: 600, command: "cargo build" },
      // `nohup` in a subshell: init's child, on the shell's account.
      { pid: 602, ppid: 1, command: "make -j8" },
    ];
    const rows = [{ pid: 100, ppid: 1, command: "bun server.ts" }, ...table];
    const shells = createPersonalShells(() => ({
      terminals: [{ id: "term:mine", parentSessionKey: null, pid: 600 }],
      agents: cli ? ["term:mine"] : [],
      agentPids: cli ? [700] : [],
      rows,
      detached: new Map([["term:mine", [602]]]),
    }));
    shells(); // the person's own, while it is
    // The CLI is seen for a beat before it is known to be one.
    rows.push({ pid: 700, ppid: 600, command: "claude" });
    shells();
    cli = true;
    rows.push({ pid: 701, ppid: 700, command: "tsc -p ." }, { pid: 603, ppid: 601, command: "rustc main.rs" });
    const personal = shells();
    expect(personal.has("term:mine")).toBe(false);

    const heat = agentProcesses(rows.map((r) => ({ ...r, cpuPct: 90 })), {
      serverPid: 100, sessions: new Map([["term:mine", [600, 602]]]), personal, personalJobs: shells.jobs(), roots: [],
    });
    expect(heat.map((p) => p.pid).filter((pid) => pid !== 600).sort()).toEqual([700, 701]);
    // And the round for stopped orphans never closes them.
    const i = { detached: new Map([["term:mine", [602]]]), personal, jobs: shells.jobs(), sessionKeyOf: () => null };
    expect([601, 602, 603, 700, 701].map((pid) => ofPersonalShell(pid, i))).toEqual([true, true, false, false, false]);
  });
});
