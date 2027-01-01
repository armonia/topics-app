/**
 * The memory gate in Rust on inputs held to what Bun's functions answered on the
 * same ones (`memory_gate.cases.json`). Answers are compared as JSON text: key
 * order and number format included.
 *
 *   cargo build --release --manifest-path native/server-prompt/Cargo.toml
 *   bun test ./native/server-prompt/parity/memory_gate.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDriver } from "./run";
import { recordedCases } from "../../recorded";
import { checksMemFloorGB, checksMemFloorIsOff } from "../../../shared/checks-memory-floor";

let driver: ReturnType<typeof startDriver>;
let dir: string;
beforeAll(() => {
  driver = startDriver();
  dir = mkdtempSync(join(tmpdir(), "parity-mem-"));
});
afterAll(() => {
  driver.stop();
  rmSync(dir, { recursive: true, force: true });
});

const recorded = recordedCases(import.meta.path);
/** What is kept of an answer of Bun is its JSON text. */
async function same(op: string, args: unknown) {
  const answer = await driver.ask("memory_gate", op, args);
  if ("error" in answer) throw new Error(answer.error);
  expect(JSON.stringify(answer.ok)).toBe(recorded.take(op));
}

// The tools macOS is read with.
const VM_STAT_BIN = "/usr/bin/vm_stat";
const SYSCTL_BIN = "/usr/sbin/sysctl";

const MEMINFO = "MemTotal:       32000000 kB\nMemAvailable:   12345678 kB\nSwapTotal: 8000000 kB\nSwapFree: 1000000 kB\n";
const VM_STAT = [
  "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
  "Pages free:                               4000.",
  "Pages inactive:                         300000.",
  "Pages speculative:                        1000.",
  "Pages purgeable:                          2000.",
  "Pages wired down:                       150000.",
  "File-backed pages:                      200000.",
  "Pages occupied by compressor:           250000.",
  "Swapins:                                  5000.",
  "",
].join("\n");
const MOUNTINFO = "30 23 0:26 / /sys/fs/cgroup rw,nosuid - cgroup2 cgroup2 rw\n";

describe("available memory", () => {
  const files: Record<string, string> = {
    "/proc/meminfo": MEMINFO,
    "/proc/self/cgroup": "0::/system.slice/topics.service\n",
    "/proc/self/mountinfo": MOUNTINFO,
    "/sys/fs/cgroup/system.slice/topics.service/memory.high": "4000000000\n",
    "/sys/fs/cgroup/system.slice/topics.service/memory.max": "max\n",
    "/sys/fs/cgroup/system.slice/topics.service/memory.current": "3000000000\n",
    "/sys/fs/cgroup/system.slice/topics.service/memory.stat": "anon 1\ninactive_file 500000000\n",
    "/sys/fs/cgroup/system.slice/memory.max": "9000000000\n",
    "/sys/fs/cgroup/system.slice/memory.current": "8500000000\n",
  };
  const cases: Array<[string, Record<string, string>, string | null, number | null]> = [
    ["linux", files, null, null],
    ["linux", { "/proc/meminfo": MEMINFO }, null, null],
    ["linux", {}, null, null],
    ["linux", { ...files, "/proc/self/mountinfo": "30 23 0:26 /docker /sys/fs/c\\040g/ rw - cgroup2 x rw\n" }, null, null],
    ["darwin", {}, VM_STAT, null],
    ["darwin", {}, "nothing", null],
    ["darwin", {}, null, null],
    ["win32", {}, null, 8_000_000_000],
    ["win32", {}, null, 0],
    ["freebsd", {}, null, null],
  ];
  test("per platform", async () => {
    for (const [platform, tree, vmStat, free] of cases) {
      await same("available", { platform, files: tree, vmStat, free });
    }
  });
  test("parsers", async () => {
    for (const text of [MEMINFO, "MemAvailable: x kB", "", "a\r\nMemAvailable:\t2048 kB\r\n"]) {
      await same("linuxMemory", { text });
    }
    for (const text of ["0::/a/b\n", "1:cpu:/x\n0::/\n", "0::/a b\n", ""]) await same("cgroupPath", { text });
    for (const text of [MOUNTINFO, "1 2 3 / /m - ext4 d rw\n", "x - cgroup2"]) await same("cgroupMount", { text });
    for (const text of [VM_STAT, VM_STAT.replace("Pages purgeable", "x"), VM_STAT.replace("Pages free", "y"), ""]) {
      await same("vmStat", { text });
    }
  });
});

test("card peaks: load, record, queries and the file written", async () => {
  // A fixed instant and machine size: both are inputs.
  const now = 1_800_000_000_000;
  const totalmemBytes = 34_359_738_368;
  const initial = JSON.stringify([
    { taskId: "a", gb: 1.5, at: now - 1000, extra: "kept" },
    { taskId: "old", gb: 2, at: now - 80 * 3600_000 },
    { taskId: "future", gb: 2, at: now + 3600_000 },
    { taskId: "huge", gb: 1e9, at: now },
    { taskId: 3, gb: 1, at: now },
    null,
  ]);
  const records = [
    { id: "b", gb: 2.25, at: now }, { id: "a", gb: 3, at: now }, { id: "", gb: 1, at: now }, { id: "c", gb: -1, at: now },
    ...Array.from({ length: 9 }, (_, i) => ({ id: `t${i}`, gb: 0.5 + i, at: now - i })),
  ];
  for (const [content, recs] of [[initial, records.slice(0, 2)], [initial, records], ["{}", records.slice(0, 1)], ["not json", []]] as const) {
    const rustPath = join(dir, "peaks-rust.json");
    writeFileSync(rustPath, content);
    await same("peaks", { path: rustPath, totalmem: totalmemBytes, now, records: recs, query: "a" });
    expect(readFileSync(rustPath, "utf8")).toBe(recorded.take("peaks file"));
  }
});

const PS_CPU = [
  " 12.5  1048576 /Applications/Safari.app/Contents/MacOS/Safari",
  "  3.0   524288 /usr/local/bin/node /srv/app/dist/index.js",
  "  1.25  262144 bun run /x/tools/watch.ts --flag",
  " 1.5  100 extra",
  "  0.05  2048   /System/Library/x.xpc/Contents/MacOS/com.apple.WebKit.GPU   ",
  "garbage",
  "40 10 /bin/zsh",
  " 2 90000000 python3 -m http.server",
  " 1 100 a\r",
].join("\n");

const reading = (over: object = {}) => ({
  pressure: "warn", memTotalMB: 32000, availableMB: 1000, wiredMB: 2, compressedMB: 3, swapUsedMB: 9000, swapins: 10,
  load: [1.5, 2, 3], topMem: [], topCpu: [], ...over,
});

describe("memory history", () => {
  test("parsers", async () => {
    for (const text of ["1", " 2\n", "4", "3", ""]) await same("pressureName", { text });
    for (const text of [VM_STAT, "x"]) await same("wired", { text });
    for (const text of [MEMINFO, "SwapTotal: 4 kB\n", ""]) await same("meminfo", { text });
    for (const text of ["pswpin 1234\n", "a\npswpin  7", "pswpout 1"]) await same("swapins", { text });
    for (const text of [PS_CPU, ""]) await same("topGroups", { text });
  });

  test("lines, pruning and the pressure check", async () => {
    const t0 = 1_800_000_000;
    const high = (i: number, over: object = {}) => JSON.stringify({ t: t0 + i * 300, swapUsedMB: 9000, memTotalMB: 32000, swapinsDelta: 5, ...over });
    const long = Array.from({ length: 40 }, (_, i) => high(i)).join("\n");
    const texts = [
      "", long, `${long}\n{"t":`, `${high(1)}\n${high(0)}\nnull\n{"t":"3"}\n`,
      [high(0), high(10), high(11)].join("\n"),
      JSON.stringify({ t: t0, swapUsedMB: null }),
      JSON.stringify({ t: t0 }),
      JSON.stringify({ t: t0, swapUsedMB: 1234, memTotalMB: 32000, swapinsDelta: null }),
    ];
    for (const text of texts) {
      for (const now of [t0, t0 + 39 * 300 + 10, t0 + 39 * 300 + 5000]) {
        await same("history", { text, now, days: 0.05 });
      }
    }
    for (const previous of [null, { swapins: 3 }, { swapins: 30 }, { swapins: null }]) {
      await same("buildSample", { reading: reading(), t: 5, previous });
    }
  });

  test("one reading per platform, failed sources included", async () => {
    const ok = (stdout: string) => ({ stdout, code: 0, missing: false, timedOut: false });
    const darwinRuns = {
      [VM_STAT_BIN]: ok(VM_STAT),
      [`${SYSCTL_BIN} -n vm.swapusage`]: ok("total = 6144.00M  used = 4710.25M  free = 1433.75M  (encrypted)\n"),
      [`${SYSCTL_BIN} -n kern.memorystatus_vm_pressure_level`]: ok("2\n"),
      "/bin/ps -Ao pcpu=,rss=,command=": ok(PS_CPU),
    };
    const cases = [
      { platform: "darwin", runs: darwinRuns, files: {}, totalmem: 34_359_738_368 },
      { platform: "darwin", runs: { [VM_STAT_BIN]: { ...ok("x"), code: 1 } }, files: {}, totalmem: 0 },
      { platform: "linux", runs: { "ps -Ao pcpu=,rss=,command=": ok(PS_CPU) }, files: { "/proc/meminfo": MEMINFO, "/proc/vmstat": "pswpin 9\n" }, totalmem: 1e10 },
      { platform: "linux", runs: {}, files: {}, totalmem: 1e10 },
      { platform: "win32", runs: {}, files: {}, totalmem: 1e10 },
    ];
    for (const c of cases) {
      const load = [0.12345, 7.005];
      await same("readMemory", {
        ...c, load, vmStatBin: VM_STAT_BIN, sysctlBin: SYSCTL_BIN,
        // What Bun's two parsers answered: the Rust side takes them as ports.
        parsedVm: recorded.take("parsed vm_stat"),
        parsedSwap: recorded.take("parsed swap"),
      });
    }
  });

  test("the sampler appends, prunes and stays off at zero days", async () => {
    const t = 1_800_000_000_000;
    const rounds = [
      { days: 0, now: t, reading: reading() },
      { days: 1, now: t, reading: reading({ swapins: 20 }) },
      { days: 1, now: t + 60_000, reading: reading({ swapins: 25 }) },
      { days: 1, now: t + 2 * 86_400_000, reading: reading({ swapins: 2 }) },
    ];
    await same("sampler", { path: join(dir, "h-rust", "m.jsonl"), rounds });
  });
});

describe("dispatch inputs and queue", () => {
  test("history ring", async () => {
    const records = [
      { at: 1000, freeGB: 4.7 }, { at: 1001, freeGB: 4 }, { at: 61_000, freeGB: 4.5, running: 2 }, { at: 70_000, freeGB: -1 },
      ...Array.from({ length: 130 }, (_, i) => ({ at: 121_000 + i * 60_000, freeGB: i })),
    ];
    for (const [recs, now] of [[records.slice(0, 4), 61_000], [records, 8_000_000]] as const) {
      await same("dispatchHistory", { records: recs, now });
    }
  });

  test("labels and references", async () => {
    const names = ["claude", " Claude-Code ", "claude code", "claude-cli", "my-JARVIS-x", " Safari ", ""];
    for (const text of names) {
      await same("consumerLabel", { text });
    }
    for (const text of ["", "abc", "é€😀", "\uFEFFa"]) await same("encodeRef", { text });
    for (const text of ["legacy", "MQ_", "MQ_6162_63", "MQ_C3", "MQ_C3A9", "MQ_zz", "MQ_616", "MQ_61__62", "MQ_EFBB_BF41", "MQ_6a", "MQ_FFFE"]) {
      await same("decodeRef", { text });
    }
    for (const text of ["Fix login", "deadbeef1", "DEADBEEF", "the Runtime", "pid 4", "rapid", "processo", "my process", "id", "idea", "éid", "prezzaſ"]) {
      await same("title", { text });
      await same("consumerName", { text });
    }
  });

  const card = (id: string, projectId: string, priority: number, createdAt: string, over: object = {}) =>
    ({ id, projectId, priority, createdAt, text: `text ${id}`, queueable: true, ...over });
  const base = {
    cards: {
      r1: card("r1", "p1", 1, "2026-01-01T00:00:00.000Z"),
      a: card("a", "p1", 1, "2026-01-02T00:00:00.000Z"),
      b: card("b", "p2", 3, "2026-01-01T00:00:00.000Z"),
      c: card("c", "p1", 3, "2026-01-03T00:00:00.000Z", { text: "runtime deadbeef00" }),
      d: card("d", "p2", 2, "2026-01-01T00:00:00.000Z", { queueable: false }),
      e: card("e", "p3", 2, "2026-01-01T00:00:00.000Z"),
    },
    active: ["r1", "gone"], waiters: ["a", "b", "c", "d", "e"], cannotWait: ["e"], boardOrder: null as string[] | null,
    memory: { freeGB: 3.5, at: 1_800_000_000_000 } as object | null, held: 2.5,
    history: [{ at: 0, freeGB: 1 }, { at: 60_000, freeGB: 2, running: 0 }] as unknown[] | null,
    consumers: [{ label: "A", gb: 1 }, { label: " ", gb: 5 }, { label: "pid 1", gb: 9 }, { label: "C", gb: 0 }, { label: "D", gb: 2 }, { label: "E", gb: 2 }],
    costs: { r1: 1.5, a: 2, b: 3 }, cost: 1 as number | null, startGB: 6 as number | null,
  };
  type Scenario = typeof base & { cardsThrow?: boolean };
  test("snapshot, failures included", async () => {
    const scenarios: Scenario[] = [
      base,
      { ...base, memory: null, history: null, costs: {} as never },
      { ...base, memory: { freeGB: null, at: null } },
      { ...base, cardsThrow: true },
      { ...base, boardOrder: ["p1", "p1", "nope"] },
      { ...base, cost: null },
    ];
    for (const s of scenarios) {
      const bun = recorded.take<{ value?: unknown }>("snapshot of Bun");
      if (!("value" in bun)) expect("error" in (await driver.ask("memory_gate", "snapshot", s))).toBe(true);
      else await same("snapshot", s);
    }
    const answer = await driver.ask("memory_gate", "snapshot", { ...base, startGB: null });
    expect(answer).toEqual({ error: recorded.take("snapshot without startGB") });
  });

  test("the publisher announces only the cards that changed", async () => {
    const item = (id: string, position: number, total = 3, costGB = 1) =>
      ({ taskId: recorded.take(`ref ${id}`), boardId: "b", reason: "waiting-memory", position, total, costGB });
    const snapshots = [[item("a", 1), item("b", 2)], [item("a", 1), item("b", 2)], [item("b", 1, 2), item("c", 2, 2)], [], []];
    await same("publisher", { snapshots });
  });

  test("start anyway, every refusal", async () => {
    const card = (status: string, over: object = {}) => ({ status, waiter: true, ...over });
    const scenarios = [
      { cards: { a: card("todo") }, inFlight: [], calls: ["a", "a", "zz"], starts: ["a"] },
      { cards: { a: card("todo") }, inFlight: [], calls: ["a"], starts: [] },
      { cards: { a: card("in_progress") }, inFlight: ["a"], calls: ["a"], starts: [] },
      { cards: { a: card("todo", { waiter: false }), b: card("todo", { remote: true }), c: card("todo") }, inFlight: [], calls: ["a", "b"], starts: [] },
      { cards: { a: card("todo") }, inFlight: [], calls: ["a"], starts: [], seatTaken: true },
      { cards: { a: card("todo") }, inFlight: [], calls: ["a"], starts: [], checks: 1 },
      { cards: { a: card("todo") }, inFlight: [], calls: ["a", "a"], starts: [], dispatchError: "boom" },
    ] as Array<Record<string, any>>;
    for (const s of scenarios) {
      await same("start", s);
    }
  });

  test("pressure signal", async () => {
    const updates = [false, true, true, false];
    await same("pressureSignal", { updates });
  });

  test("checks floor", async () => {
    for (const value of [undefined, null, "3", -4, 0, 0.4, 2.5, 3.5, 15.5, 99]) {
      const gb = checksMemFloorGB({ checksMemFloorGB: value as number });
      // `shared/`: asked live.
      const answer = await driver.ask("memory_gate", "floor", { value });
      expect(answer).toEqual({ ok: { gb, off: checksMemFloorIsOff(gb) } });
    }
  });
});

describe("macOS pressure gate", () => {
  const calm = { platform: "darwin", swapUsedMB: 100, swapTotalMB: 6144, swapGrowthMB: 0, compressorPages: 10, pageSize: 16384, totalRamBytes: 34_359_738_368, pressureLevel: 1, availMB: 5000 };
  test("verdicts", async () => {
    const readings = [
      calm,
      { ...calm, platform: "linux", pressureLevel: 4 },
      { ...calm, swapGrowthMB: 1025 },
      { ...calm, swapGrowthMB: 2304, swapUsedMB: 4813.5, swapTotalMB: 0 },
      { ...calm, swapGrowthMB: 1280, swapUsedMB: null },
      { ...calm, availMB: 70.5, compressorPages: 600_000 },
      { ...calm, availMB: 70, compressorPages: 600_000, totalRamBytes: 0 },
      { ...calm, pressureLevel: 2 },
      { ...calm, pressureLevel: 4, availMB: null },
    ];
    const custom = { pressureLevel: 5, freeMB: 6000, compressorPct: 0, swapGrowthMB: 256, swapGrowthMin: 5 };
    for (const reading of readings) {
      await same("verdict", { reading });
      await same("verdict", { reading, thresholds: custom });
    }
    for (const text of ["2\n", " 4 ", "x", "", "1 2"]) await same("pressureLevel", { text });
  });

  test("from the sampler's readings, with and without the swap history", async () => {
    const sample = (at: number, swapUsedMB: number | null, over: object = {}) =>
      ({ at, availGB: 4, swapins: 1, compressorPages: 10, pageSize: 16384, swapUsedMB, swapTotalMB: 6144, pressureLevel: 1, ...over });
    const rounds = [
      { now: 1000, samples: [] },
      { now: 1000, samples: [sample(1000, 100)] },
      { now: 61_000, samples: [sample(1000, 100), sample(61_000, 2000)] },
      { now: 200_000, samples: [sample(61_000, 2000)] },
      { now: 70_000, samples: [sample(80_000, 1)] },
      { now: 4_000_000, samples: [sample(4_000_000, 2500, { availGB: 0.05, compressorPages: 900_000 })] },
    ];
    for (const history of [false, true]) {
      await same("fromSamples", { rounds, history, platform: "darwin", ram: 34_359_738_368, gap: 30_000 });
    }
  });
});

describe("memory owners", () => {
  const ps = [
    "  1     0   1000 /sbin/launchd",
    " 10     1 900000 /Applications/Safari.app/Contents/MacOS/Safari",
    " 11     1 700000 /System/Library/WebKit.xpc/Contents/MacOS/com.apple.WebKit.WebContent",
    " 12     1 700000 /System/Library/Frameworks/com.apple.WebKit.GPU.xpc/Contents/MacOS/x",
    " 20     1 800000 /Applications/Topics.app/Contents/MacOS/topics",
    " 21    20 800000 node /x/server.js",
    " 30     1 750000 /usr/local/bin/claude",
    " 31     1 600000 /Users/x/.local/share/claude/versions/2.1.0/claude --print",
    " 32     1 600000 /opt/homebrew/bin/claude",
    " 33     1 600000 /opt/homebrew/bin/Claude",
    " 40     1 500000 node /srv/My Tool/dist/index.js -x",
    " 50     1 250000 /a/b/tie",
    " 51     1 750000 /a/b/tie2",
    " 60     1 499999 /small",
    " 70     1 abc bad",
    " 80     1 600000 /trail   ",
  ].join("\n");
  test("names", async () => {
    for (const text of [
      "/Applications/Safari.app/Contents/MacOS/Safari", "/x/com.apple.WebKit.GPU.xpc/y", "/x/a..xpc/y", "node", "/usr/bin/node /p/dist/index.js",
      "bun run cli.mjs", "python3 -m x", "deno /main.ts", "electron /a/node_modules/.bin/cli", "", "   ", "/", "ruby /x/y.cjs",
    ]) await same("familyName", { text });
    await same("psRows", { text: ps });
  });
  test("owners, sentence and log field", async () => {
    const responsible: Record<string, number> = { 11: 10, 12: 20 };
    for (const [top, floor] of [[3, 0.5], [20, 0], [1, 100]] as const) {
      const markers = ["/Topics.app/", ""];
      await same("owners", { text: ps, self: 999, markers, responsible, top, floor });
    }
  });
  test("the reader puts the footprint over the rss", async () => {
    const footprint: Record<string, number> = { 30: 2_450_000, 10: 1_250_000 };
    for (const text of [ps, null]) {
      await same("reader", { text, self: 999, markers: ["/Topics.app/"], responsible: {}, footprint });
    }
  });
});

test("footprint watch: groups, log line and the single card", async () => {
  const rows = [
    { pid: 1, ppid: 0, command: "bun server.ts" }, { pid: 2, ppid: 1, command: "pty-bridge" }, { pid: 3, ppid: 2, command: "zsh" },
    { pid: 4, ppid: 3, command: "vim" }, { pid: 5, ppid: 0, command: "/Applications/Topics Dev.app/Contents/MacOS/topics" },
    { pid: 6, ppid: 0, command: "/System/com.apple.WebKit.WebContent" }, { pid: 7, ppid: 0, command: "/System/com.apple.WebKit.GPU" },
  ];
  const roots = [{ kind: "server", pid: 1 }, { kind: "pty-bridge", pid: 2 }];
  const responsible: Record<string, number> = { 6: 5, 7: 99 };
  const footprint: Record<string, number> = { 1: 3_000_000, 2: 1000, 3: 2000, 4: 500, 5: 1_000_000, 6: 900_000 };
  const now = 1_800_000_000_000;
  const base = { platform: "darwin", rows, roots, responsible, footprint, now };
  const scenarios: Array<Record<string, unknown>> = [
    { ...base, env: "1000000", rounds: 1 },
    { ...base, env: "-1", rounds: 2, boardId: "b" },
    { ...base, env: "1", rounds: 4, boardId: "b" },
    { ...base, env: "0x10", rounds: 3, boardId: "b", open: "card-1" },
    { ...base, env: "1", rounds: 4 },
    { ...base, platform: "linux", rounds: 1 },
  ];
  for (const s of scenarios) {
    await same("watch", s);
  }
});
