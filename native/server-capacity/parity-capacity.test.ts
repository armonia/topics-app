/**
 * The free slots, the floors and the card weights in Rust, held to what the Bun
 * code they replace answered to the same questions (recorded in
 * `parity-capacity.cases.json`, long answers as hashes).
 *
 *   cargo build --manifest-path native/server-capacity/Cargo.toml
 *   bun test ./native/server-capacity/parity-capacity.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test as bunTest } from "bun:test";
import { recordedCases } from "../recorded";
import { Database } from "bun:sqlite";
import { startDriver, type Question } from "./driver-capacity";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Obj = Record<string, any>;

const cases = recordedCases(import.meta.path);
let current = "";
const test = (name: string, fn: () => unknown, timeout?: number) => bunTest(name, () => { current = name; return fn() as Promise<void>; }, timeout);
/** JSON with sorted keys, so that a hash does not hang on their order. */
const canon = (v: unknown): string => JSON.stringify(v, (_, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, (x as Obj)[k]])) : x));
const sha = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, 16);
/** A long answer is kept and compared as a hash. */
const squash = (v: Json): Json => (canon(v).length > 80 ? { sha256: sha(canon(v)) } : v);

let driver: ReturnType<typeof startDriver>;
/** Each reading of the whole machine starts far after the one before. */
let clock = 1_790_000_000_000;
beforeAll(() => { driver = startDriver(); });
afterAll(() => { driver?.stop(); });

/** Asks Rust and holds the answer to the one Bun gave. */
async function same(question: Question): Promise<void> {
  const want = cases.take<Json>(`${current}: ${sha(JSON.stringify(question))}`);
  expect(squash((await driver.ask(question)) as Json), JSON.stringify(question)).toEqual(want);
}

/** A fixed sequence: a red is the same red at the next run. */
function sequence(seed: number) {
  let state = seed;
  const next = () => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
  return {
    /** Few digits, so that the JSON reader of either side cannot round it. */
    number: (lo: number, hi: number, digits = 3) => Number((lo + next() * (hi - lo)).toFixed(digits)),
    pick: <T>(list: readonly T[]): T => list[Math.min(list.length - 1, Math.floor(next() * list.length))]!,
    yes: () => next() < 0.5,
  };
}

test("the constants copied from other files, and the ones of these", async () => {
  await same({ ask: "constants" });
});

test("numbers are printed as `toFixed` prints them, exact halves included", async () => {
  const r = sequence(1);
  const values = [0, 0.05, 0.25, 0.35, 0.45, 0.5, 0.75, 1.005, 1.5, 2.5, 8.345, 10.125, 0.125, 1e21, 123456789.5, -0.25, -0.01, -2.5];
  for (let i = 0; i < 400; i++) values.push(r.number(0, 500, r.pick([0, 1, 2, 3, 4])));
  await same({ ask: "fixed", values });
});

describe("the memory of the machine", () => {
  const vm = [
    "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:      49689.\nPages speculative:   36974.\nPages purgeable:\t26839.\nFile-backed pages:  705344.\nPages occupied by compressor:  316162.\nSwapins: 9123456.\nSwapouts: 7.",
    "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 7040.\nPages stored in compressor: 9.\nPages occupied by compressor: 1000.",
    "Pages free: 100.\nPages inactive: 50.", "(page size of 0 bytes)\nPages free: 1.", "page size of 4096 bytes", "Pages free:100", "not vm_stat", "",
    `page size of ${"9".repeat(400)} bytes\nPages free: 1.`,
  ];

  test("every line of `vm_stat`", async () => {
    for (const out of vm) await same({ ask: "vmStat", out });
  });

  test("the probe on the three platforms, with mute commands", async () => {
    const swaps = ["total = 16384.00M  used = 15805.31M  free = 578.69M  (encrypted)", "total = 0.00M  used = 0.00M", "used = 1.2.3M", "junk", null];
    for (const platform of ["darwin", "linux", "win32"] as const) {
      for (const out of [...vm, null]) for (const swap of swaps) for (const level of ["2\n", " 4 ", "garbage", null]) {
        await same({ ask: "probe", platform, vm: out, swap, level, linuxMb: 8000, load1: 3.25 });
      }
    }
  }, 30_000);
});

test("the floors and the pressure gate, sentence by sentence", async () => {
  const r = sequence(2);
  for (let i = 0; i < 1500; i++) {
    const heldGB = r.pick([null, r.number(0, 20, 2), 6, 10, 12]);
    const q = {
      disk: r.pick([null, 500, r.number(0, 30, 2), 12]), diskFloor: r.pick([12, 15.5, 30]), processes: r.yes(),
      memory: r.pick<Obj | "throw">(["throw", { measurable: false, latestGB: null, heldGB: null, coveredMs: 0 },
        ...Array.from({ length: 6 }, () => ({ measurable: true, latestGB: heldGB, heldGB, coveredMs: r.number(-10, 200_000, 0) }))]),
      hold: {
        cardGB: r.pick([-1, 0, 0.42, 4, r.number(0, 6)]), reservedGB: r.pick([-1, 0, 4, r.number(0, 9)]), reservedCards: r.pick([-1, 0, 1, 2, 7]),
        spendingHere: r.yes(), ourWorkRunning: r.yes(), ...(r.yes() ? {} : { floorGB: r.pick([0, 1.5]) }),
      },
      foreign: r.pick([[], [{ name: "Browser", gb: 8.05, procs: 1 }, { name: "next-server", gb: 2.9, procs: 1 }]]),
      pressure: r.pick<Obj | null | "throw">([null, null, null, "throw", { cause: r.pick(["swap", "compressor", "pressure"]), reason: "the kernel says so" }]),
    };
    await same({ ask: "verdict", ...q });
  }
});

describe("the slots", () => {
  test("the credit of the fleet", async () => {
    const r = sequence(3);
    for (let i = 0; i < 500; i++) {
      const q = { cores: r.pick([1, 4, 12, 64]), ours: r.pick([-5, 0, 99, 1e6, r.number(0, 14)]), running: r.pick([-3, 0, 1, 2, 9]), other: r.pick([null, -2, 0, 12, r.number(0, 20)]) };
      await same({ ask: "slots", ...q });
    }
  });

  test("the window of the others' CPU", async () => {
    const r = sequence(4);
    for (let run = 0; run < 40; run++) {
      let now = 1_000;
      const steps = Array.from({ length: 40 }, () => {
        now += r.pick([0, 3_000, 10_000, 45_000, 45_001, 80_000]);
        return { other: r.pick([null, NaN, -1, 1, 9, r.number(0, 12)]), now, at: r.pick([null, null, 1, 2]) };
      });
      await same({ ask: "smooth", steps });
    }
  });

  test("the whole reading, on machines from two cores up", async () => {
    const r = sequence(5);
    // The core count never goes down inside a process, so the machines grow.
    for (const cores of [12, 24, 32, 64]) {
      for (let i = 0; i < 250; i++) {
        const totalMem = r.pick([8, 16, 34, 128]) * 1e9 + r.number(0, 9e8, 0);
        const load1 = r.number(0, cores * 2, 2);
        const now = (clock += 1_000_000);
        const q = {
          cores, totalMem, load1, running: r.pick([0, 1, 4, 20, 99]), processes: r.yes(), share: r.pick([0, 0.1, 0.6, 0.8, 0.95, 2]),
          frozen: r.pick([-1, 0, 2]), swapFrozen: r.pick([0, 3]), resources: r.yes(), avail: r.pick([null, "throw" as const, 0.3, r.number(-1, 40, 2)]),
          cpu: r.pick([null, "throw" as const, 41.5, 140]), sessionCores: r.pick([[], [0.5], [r.number(0, 6), r.number(0, 6)]]), cardPeaks: r.pick([[], [5], [4.4, 5.2, 9]]),
          fleet: r.pick<Obj | null | "throw">([null, "throw", ...Array.from({ length: 6 }, (_, k) => ({
            coreUnits: r.number(0, cores), scriptsCoreUnits: r.number(0, 3), otherCoreUnits: r.number(0, cores), memGB: r.number(0, 9), cores, at: now,
            ...(k % 2 ? { otherByProject: [{ projectPath: "/p", processCount: 2, memoryMB: 10, coreUnits: r.number(0, 3) }] } : {}),
          }))]),
        };
        await same({ ask: "capacity", ...q });
        if (i % 25 === 0) await same({ ask: "structural", cores, totalMem });
      }
    }
  });

  test("the reading leaves with its keys in the same order", async () => {
    const fleet = { coreUnits: 1, scriptsCoreUnits: 0, otherCoreUnits: 0, memGB: 1, cores: 64, otherByProject: [{ projectPath: "/p", processCount: 1, memoryMB: 1, coreUnits: 1 }] };
    const got = await driver.ask({ ask: "capacity", cores: 64, totalMem: 34e9, load1: 1, running: 0, processes: true, share: 0.6, avail: 9, cpu: 1, fleet }) as { reading: unknown };
    expect(JSON.stringify(got.reading)).toBe(cases.take<string>("the reading, key by key"));
  });
});

test("the machine-wide row of the settings, as people and old versions left it", async () => {
  const old = "CREATE TABLE board_settings (project_id TEXT PRIMARY KEY, max_agents INTEGER, max_agents_auto INTEGER);";
  const now = "CREATE TABLE board_settings (project_id TEXT PRIMARY KEY, max_agents INTEGER, max_agents_auto INTEGER, max_agents_mode TEXT, machine_budget_share REAL, agent_cost_cap_cents INTEGER, agent_cost_cap_cents_24h INTEGER, checks_mem_floor_gb REAL);";
  const cases = ["", old, now, "CREATE TABLE board_settings (project_id TEXT);"];
  for (const max of ["NULL", "0", "0.4", "-5", "7", "7.9", "999", "'12'", "'0x10'", "' 4 '", "'abc'", "''"]) {
    for (const auto of ["NULL", "0", "1", "''", "'x'", "0.5"]) cases.push(`${old} INSERT INTO board_settings VALUES ('*', ${max}, ${auto});`);
  }
  for (const [mode, share] of [["'resources'", "0.8"], ["'count'", "1"], ["'x'", "'half'"], ["NULL", "NULL"], ["'resources'", "9e999"]]) {
    for (const cents of ["NULL", "0", "-1", "12.9", "'5'", "'x'"]) for (const floor of ["NULL", "0", "2.5", "999", "-4", "'x'"]) {
      cases.push(`${now} INSERT INTO board_settings VALUES ('*', 3, 0, ${mode}, ${share}, ${cents}, ${cents}, ${floor});`);
    }
  }
  for (const sql of cases) {
    const db = new Database(":memory:");
    if (sql) db.exec(sql);
    await same({ ask: "settings", sql });
    db.close();
  }
});

describe("the weight of a card", () => {
  type Step = { do: string; now: number; id?: string; board?: string | null; tree?: number | null; turns?: { taskId: string; projectId: string }[]; gb?: number | "throw"; peak?: [number, number] };

  test("random lives of cards, with the file they write", async () => {
    const r = sequence(6);
    const ids = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k"];
    const boards = ["x", "y", "7", "3", ""];
    for (let run = 0; run < 120; run++) {
      let now = 1_790_000_000_000;
      const steps: Step[] = Array.from({ length: 120 }, () => {
        now += r.pick([0, 60_000, 600_000, 21_600_000, 90_000_000]);
        const id = r.pick(ids);
        const what = r.number(0, 10, 1);
        if (what < 2) return { do: "sample", now, tree: r.pick([null, 0, r.number(0.1, 2)]), turns: [] };
        if (what < 5) return { do: "sample", now, tree: r.number(0.1, 12), turns: [id, r.pick(ids)].map((taskId) => ({ taskId, projectId: r.pick(boards) })) };
        if (what < 7.5) return { do: "finish", now, id };
        if (what < 8) return { do: "check", now, id, gb: r.pick(["throw" as const, r.number(0, 7)]) };
        if (what < 8.5) return { do: "live", now, id, peak: [r.number(0, 3), r.pick([1, 2, 3])] };
        return r.yes() ? { do: "price", now, board: r.pick([...boards, null]) } : { do: "machine", now };
      });
      await same({ ask: "weights", saved: null, steps });
    }
  });

  test("a file from before, broken or edited by hand", async () => {
    const at = 1_790_000_000_000;
    const vote = (taskId: string, gb: number) => ({ taskId, gb, at });
    const good = [vote("a", 2), vote("b", 1.5), vote("c", 3)];
    const files = [
      "{broken", "null", "3", '"abc"', "[]", "", JSON.stringify([good]), JSON.stringify({ x: good }), JSON.stringify({ x: [...good, null, 3, "s", { taskId: 7, gb: 9, at }] }),
      JSON.stringify({ x: [{ ...vote("a", 2), note: "kept" }, { gb: 1, at, taskId: "b" }, vote("c", 3)], 9: good, 1: good }),
      JSON.stringify({ x: good, y: null, z: good }), JSON.stringify({ x: [vote("a", -1), ...good.slice(1)] }), JSON.stringify({ x: Array.from({ length: 14 }, (_, i) => vote(`v${i}`, i / 2)) }),
    ];
    const now = at + 1000;
    const steps: Step[] = [
      { do: "price", now, board: "x" }, { do: "price", now, board: "z" }, { do: "price", now, board: "0" }, { do: "machine", now },
      { do: "check", now, id: "a", gb: 5 }, { do: "price", now, board: "x" }, { do: "sample", now, tree: 1, turns: [] },
      { do: "sample", now, tree: 2, turns: [{ taskId: "b", projectId: "x" }] }, { do: "finish", now, id: "b" }, { do: "price", now, board: "x" },
    ];
    for (const saved of files) await same({ ask: "weights", saved, steps });
  });
});

describe("the exemption of a board with no local checks", () => {
  test("which boards, and how much memory must stay free", async () => {
    const commands = [[], ["github-ci:unit"], [" github-ci:e2e "], ["bun test"], ["github-ci:unit", "bun run lint"], ["bun run e2e:all"], ["rebuild"], ["vite build"], ["npm run build-all"], ["perché_build"], ["èbuild"]];
    for (const list of commands) for (const template of ["", "  ", "queue {cwd}"]) {
      await same({ ask: "noLocalChecks", commands: list, template });
    }
    for (const clear of [true, false]) for (const held of [null, NaN, 1.9, 2, 2.42, 3, 9]) for (const gb of [0, -1, 0.42, 1, Infinity]) {
      await same({ ask: "exemption", clear, held, gb });
    }
  });

  test("random days of the reservations", async () => {
    const r = sequence(7);
    const ids = ["a", "b"];
    for (let run = 0; run < 150; run++) {
      const noAttempts = r.number(0, 1) < 0.1;
      const template = r.pick(["", "queue"]);
      const card = (id: string): Obj => ({ id, projectId: "p", status: r.pick(["in_progress", "in_progress", "review"]), dispatchWeight: r.pick([null, null, "heavy", "light"]) });
      const steps = Array.from({ length: 25 }, () => {
        const id = r.pick(ids);
        const what = r.pick(["reserve", "for", "for", "restore", "invalid", "inactive", "clear", "note"]);
        return {
          do: what, id, attempt: r.pick(["1", "2"]), gb: r.pick([0.42, 1, 0.625]), task: card(id),
          world: {
            persisted: r.pick([null, "throw", 1, 0, 0.42]), tableIds: r.pick([null, "throw", ["b"], ["a", "b"]]), writeFails: r.number(0, 1) < 0.2,
            tasks: { a: r.pick([null, "throw", card("a"), card("a"), card("a")]), b: r.pick([null, card("b"), card("b")]) },
            commands: r.pick<string[] | "throw">(["throw", [], ["github-ci:unit"], ["bun test"], ["bun run lint"]]),
            inFlight: r.pick([[], ["a"], ["b"], ["a", "b"]]), seatTaken: r.number(0, 1) < 0.2, cli: r.yes(),
            held: r.pick([null, "throw", { measurable: true, latestGB: 5, heldGB: 5, coveredMs: 1 }, { measurable: true, latestGB: 5, heldGB: 5, coveredMs: 1 }, { measurable: true, latestGB: 2.5, heldGB: 2.5, coveredMs: 1 }]),
          },
        };
      });

      await same({ ask: "reservations", noAttempts, template, steps });
    }
  }, 30_000);
});

test("which block speaks for the round", async () => {
  const words = [null, "", "sentence"];
  const steps: Obj[] = [];
  for (const floor of words) for (const spend of [...words, "spesa:  12 / 10", "consumo:  12 / 10", "consumo:\u00a0\ufeff9", "consumo:\u00859"]) for (const pressure of words) for (const planned of words) {
    steps.push({ floor, spend, pressure, plan: planned });
  }
  await same({ ask: "signal", steps });
});

test("the default engine and order a settings body carries", async () => {
  const bodies = [
    null, 3, "x", [], {}, { dispatchModel: 3 }, { dispatchModel: "" }, { dispatchModel: "\ufeff codex:auto\n" }, { dispatchModel: "\u0085a\u0085" }, { dispatchFallbackOrder: null },
    { dispatchFallbackOrder: "claude" }, { dispatchFallbackOrder: [] }, { dispatchFallbackOrder: ["jcode", "x", 1, null, "claude", "claude"] }, { dispatchModel: "auto", dispatchFallbackOrder: ["codex"], other: 1 },
  ];
  for (const body of bodies) {
    await same({ ask: "defaults", body });
  }
});

test("the small rules: price on a machine, hold, check queue, colour", async () => {
  for (const weight of [null, "heavy", "light"]) for (const native of [true, false]) for (const peak of [null, NaN, Infinity, 0, 63.9, 64, 700.2]) {
    await same({ ask: "plan", weight, native, peak });
  }
  const steps = [[5_000, 1_000, 5_999], [5_000, 1_000, 6_000], [3_600_000, 0, 1], [0, 1_000, 1_000], [-5, 1_000, 999], [NaN, 1, 0]].map(([ms, now, then]) => ({ ms: ms!, now: now!, then: then! }));
  await same({ ask: "hold", steps });
  const peaks: Record<string, number> = { a: 1.5, b: 0.0004 };
  const runs = [{ taskId: "a", queued: true }, { taskId: "b" }, { queued: true }, { taskId: "", queued: true }, { taskId: "b", queued: true }];
  const held = [{ taskId: "a" }, {}, { taskId: "none" }];
  await same({ ask: "checkQueue", runs, held, peaks });
  for (const value of [NaN, Infinity, -1, 2, 7.2, 7.5, 9.6, 12]) for (const threshold of [0, -1, 9.6]) for (const mode of [null, "count", "resources", "resource"]) {
    await same({ ask: "pressure", value, threshold, mode });
  }
});
