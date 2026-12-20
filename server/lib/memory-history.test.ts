/**
 * Memory history on disk and the sustained swap pressure check.
 *
 * @covers MACHINE-82
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeMachineSecurity, type ProbeEnv, type RunResult } from "./machine-security";
import { MACHINE_HEALTH_OFF, normalizeMachineHealthSetting, parseMachineHealthSettings } from "./machine-health-settings";
import {
  buildSample, createMemoryHistory, memoryHistoryPath, parseLinuxMeminfo, parseLinuxSwapins, parseMemoryHistory,
  parsePressureLevel, parseWiredMB, pruneMemoryHistory, sustainedSwapPressure, topAppGroups,
  type MemoryHistorySample, type MemoryReading,
} from "./memory-history";
import { readMemory } from "./memory-history-read";

const STEP = 300;
const NOW_S = 2_000_000_000;
const GB = 1000;

/** A run of 5-minute lines ending at NOW_S, oldest first. */
function run(count: number, over: Partial<MemoryHistorySample> = {}, endS = NOW_S): MemoryHistorySample[] {
  return Array.from({ length: count }, (_, i) => ({
    t: endS - (count - 1 - i) * STEP,
    pressure: "warn" as const,
    memTotalMB: 16 * GB,
    availableMB: 2 * GB,
    wiredMB: 3 * GB,
    compressedMB: 4 * GB,
    swapUsedMB: 8 * GB,
    swapins: 1000 + i * 50,
    swapinsDelta: 50,
    load: [3, 3, 3] as [number, number, number],
    topMem: [],
    topCpu: [],
    ...over,
  }));
}

describe("sustained swap pressure", () => {
  test("swap high and read back in every line for two hours is sustained", () => {
    expect(sustainedSwapPressure(run(25), NOW_S)).toBe(true);
  });

  test("one hour fifty-five minutes is not yet two hours", () => {
    expect(sustainedSwapPressure(run(24), NOW_S)).toBe(false);
  });

  test("one line with no swap-ins breaks the run", () => {
    const lines = run(25);
    lines[12] = { ...lines[12]!, swapinsDelta: 0 };
    expect(sustainedSwapPressure(lines, NOW_S)).toBe(false);
  });

  test("swap under a quarter of memory is not high, however much is read back", () => {
    expect(sustainedSwapPressure(run(25, { swapUsedMB: 3 * GB }), NOW_S)).toBe(false);
  });

  test("a gap (the machine slept) breaks the run", () => {
    const before = run(13, {}, NOW_S - 12 * STEP - 3600);
    expect(sustainedSwapPressure([...before, ...run(13)], NOW_S)).toBe(false);
  });

  test("a stale history is never sustained", () => {
    expect(sustainedSwapPressure(run(25), NOW_S + 30 * 60)).toBe(false);
  });
});

describe("lines of the file", () => {
  test("the delta is against the previous line; a reset counter has none", () => {
    const reading = { ...run(1)[0]!, swapins: 1200 } as MemoryReading;
    expect(buildSample(reading, NOW_S, { ...run(1)[0]!, swapins: 1000 }).swapinsDelta).toBe(200);
    expect(buildSample(reading, NOW_S, { ...run(1)[0]!, swapins: 5000 }).swapinsDelta).toBeNull();
    expect(buildSample(reading, NOW_S, null).swapinsDelta).toBeNull();
  });

  test("a torn line is skipped and older lines are pruned", () => {
    const text = `${JSON.stringify(run(1, {}, NOW_S - 20 * 86_400)[0])}\n{"t":\n${JSON.stringify(run(1)[0])}\n`;
    const all = parseMemoryHistory(text);
    expect(all).toHaveLength(2);
    expect(pruneMemoryHistory(all, NOW_S, 14).map((s) => s.t)).toEqual([NOW_S]);
  });

  test("parsers of the kernel readings", () => {
    expect(parsePressureLevel("4\n")).toBe("critical");
    expect(parsePressureLevel("9")).toBeNull();
    expect(parseWiredMB("Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages wired down:   122070.\n")).toBe(2000);
    expect(parseLinuxMeminfo("MemTotal: 2048000 kB\nMemAvailable: 1024000 kB\nSwapTotal: 1024000 kB\nSwapFree: 512000 kB\n"))
      .toEqual({ memTotalMB: 2000, availableMB: 1000, swapUsedMB: 500 });
    expect(parseLinuxSwapins("pgpgin 1\npswpin 42\n")).toBe(42);
  });

  test("app groups are summed per app, heaviest first", () => {
    const ps = [
      " 20.0 1048576 /Applications/Foo.app/Contents/MacOS/Foo",
      " 20.0 1048576 /Applications/Foo.app/Contents/Frameworks/Foo Helper.app/Contents/MacOS/Foo Helper",
      " 50.0  102400 /usr/bin/bar",
    ].join("\n");
    expect(topAppGroups(ps)).toEqual({ topMem: [{ name: "Foo", mb: 2048 }, { name: "bar", mb: 100 }], topCpu: [{ name: "bar", pct: 50 }, { name: "Foo", pct: 40 }] });
  });

  test("a system with no reading leaves the fields null, never zero", async () => {
    const r = await readMemory({ platform: "win32", run: async () => ({ code: 1, stdout: "", stderr: "", timedOut: false, missing: true }), readFile: async () => null, loadavg: () => [1, 2, 3], totalmem: () => 8e9 });
    expect(r).toMatchObject({ swapUsedMB: null, availableMB: null, pressure: null, load: [1, 2, 3], memTotalMB: 8000 });
  });
});

describe("the setting", () => {
  test("never set, malformed or out of range reads as off", () => {
    expect(parseMachineHealthSettings(null)).toEqual(MACHINE_HEALTH_OFF);
    expect(parseMachineHealthSettings("not json")).toEqual(MACHINE_HEALTH_OFF);
    expect(parseMachineHealthSettings('{"historyDays":-3}').historyDays).toBe(0);
    expect(parseMachineHealthSettings('{"historyDays":5000}').historyDays).toBe(90);
    expect(normalizeMachineHealthSetting("[1]")).toBeNull();
    expect(normalizeMachineHealthSetting('{"historyDays":14}')).toBe('{"historyDays":14,"backupCheckCommand":"","backupMaxAgeHours":0}');
  });
});

describe("the sampler", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
  const reading = run(1)[0]! as MemoryReading;

  test("off writes nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "memhist-"));
    dirs.push(dir);
    const path = memoryHistoryPath(dir);
    let reads = 0;
    const h = createMemoryHistory({ path, historyDays: () => 0, read: async () => { reads++; return reading; }, now: () => NOW_S * 1000 });
    await h.tick();
    expect(reads).toBe(0);
    expect(() => readFileSync(path)).toThrow();
  });

  test("on appends one line per round with the delta, and prunes past the days", async () => {
    const dir = mkdtempSync(join(tmpdir(), "memhist-"));
    dirs.push(dir);
    const path = memoryHistoryPath(dir);
    const old = run(1, { swapins: 100 }, NOW_S - 30 * 86_400)[0]!;
    const recent = run(1, { swapins: 900 }, NOW_S - STEP)[0]!;
    await Bun.write(path, `${JSON.stringify(old)}\n${JSON.stringify(recent)}\n`);
    let nowMs = NOW_S * 1000;
    const h = createMemoryHistory({ path, historyDays: () => 14, read: async () => ({ ...reading, swapins: 1000 }), now: () => nowMs });
    await h.tick();
    nowMs += STEP * 1000;
    await h.tick();
    const lines = parseMemoryHistory(readFileSync(path, "utf8"));
    expect(lines.map((l) => l.t)).toEqual([NOW_S - STEP, NOW_S, NOW_S + STEP]);
    expect(lines.map((l) => l.swapinsDelta)).toEqual([50, 100, 0]);
  });
});

describe("the pressure check in the machine verdict", () => {
  const MISSING: RunResult = { code: null, stdout: "", stderr: "", timedOut: false, missing: true };
  const env = (history: string | null, historyDays: number): ProbeEnv => ({
    platform: "freebsd",
    run: async () => MISSING,
    readFile: async (p) => (p === memoryHistoryPath("/data") ? history : null),
    listDir: async () => null,
    mtimeMs: async () => null,
    appDataDir: "/data",
    now: () => NOW_S * 1000,
    machineHealth: { ...MACHINE_HEALTH_OFF, historyDays },
  });
  const text = (lines: MemoryHistorySample[]) => lines.map((l) => JSON.stringify(l)).join("\n");

  test("two hours of swap read back is a warning that weighs on the verdict", async () => {
    const r = await probeMachineSecurity(env(text(run(25)), 14));
    expect(r.checks.find((c) => c.key === "pressure")).toMatchObject({ status: "warn", msgs: [{ code: "pressure.sustained", params: { hours: 2 } }] });
    expect(r.status).toBe("warn");
  });

  test("a calm history is ok", async () => {
    const r = await probeMachineSecurity(env(text(run(25, { swapinsDelta: 0 })), 14));
    expect(r.checks.find((c) => c.key === "pressure")?.status).toBe("ok");
  });

  test("with the history off there is no pressure check at all", async () => {
    const r = await probeMachineSecurity(env(text(run(25)), 0));
    expect(r.checks.map((c) => c.key)).toEqual(["updates", "disk", "access", "antivirus"]);
  });

  test("a stopped history is unknown, not a warning", async () => {
    const r = await probeMachineSecurity(env(text(run(25, {}, NOW_S - 3600)), 14));
    expect(r.checks.find((c) => c.key === "pressure")).toMatchObject({ status: "unknown", msgs: [{ code: "pressure.stale" }] });
  });
});
