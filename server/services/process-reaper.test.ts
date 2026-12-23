/**
 * The process reaper runner, mounted with an injected snapshot and a kill that
 * records: the real chain minus the trigger. Nothing here signals a real process.
 *
 * @covers MACHINE-81
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_PROCESS_REAPER_SETTINGS, type ProcessReaperSettings } from "../lib/process-reaper";
import { createProcessReaper, parseLsofCwd, type ProcessReaperDeps } from "./process-reaper";

const PS = [
  "  5000   900   501     01:00:00   2.0  90000 bun server/index.ts",
  "  6000  5000   501     01:00:00   1.0  40000 claude --model x",
  "   700     1   501  1-00:00:00   0.0  51200 node /tmp/deleted-wt/node_modules/.bin/vite",
  "   701     1   501  1-00:00:00   0.0  51200 node /home/me/live/server.js",
  "   702     1   502  1-00:00:00   0.0  51200 node /tmp/other-user/vite",
  "   703     1   501     10:00   0.0  51200 node /tmp/young/vite",
  "   704  4242   501     05:00:00  20.0 8000000 node /proj/node_modules/.bin/next dev",
].join("\n");

function harness(settings: Partial<ProcessReaperSettings>, over: Partial<ProcessReaperDeps> = {}) {
  const kills: [number, string][] = [];
  const logs: string[] = [];
  const asked = { cwd: [] as number[][], tcp: [] as number[][] };
  let swap: number | null = 10;
  const reaper = createProcessReaper({
    settings: () => ({ ...DEFAULT_PROCESS_REAPER_SETTINGS, ...settings }),
    snapshot: () => PS,
    ownPid: 5000,
    ownUid: 501,
    trackedPids: () => [6000],
    protectedPorts: () => [3333],
    listeners: async () => [{ pid: 5000, port: 3333 }],
    cwdExists: async (pids) => { asked.cwd.push([...pids]); return new Map(pids.map((p) => [p, p !== 700] as const)); },
    establishedTcp: async (pids) => { asked.tcp.push([...pids]); return new Map(pids.map((p) => [p, 0] as const)); },
    swapPercent: async () => swap,
    kill: (pid, signal) => { kills.push([pid, signal]); },
    stillSame: (pid) => pid === 700,
    sleep: async () => {},
    graceMs: 0,
    log: (m) => logs.push(m),
    ...over,
  });
  return { reaper, kills, logs, asked, setSwap: (v: number | null) => { swap = v; } };
}

describe("process reaper runner", () => {
  test("disabled by default: reads nothing, kills nothing", async () => {
    let snapshots = 0;
    const h = harness({}, { snapshot: () => { snapshots++; return PS; } });
    const r = await h.reaper.pass();
    expect(r.status).toBe("disabled");
    expect(snapshots).toBe(0);
    expect(h.kills).toEqual([]);
  });

  test("a leftover gets SIGTERM, then SIGKILL if it is still the same process; each kill is logged", async () => {
    const h = harness({ enabled: true });
    const r = await h.reaper.pass();
    expect(r.targets.map((t) => [t.pid, t.reason])).toEqual([[700, "leftover"]]);
    expect(h.asked.cwd).toEqual([[700, 701]]);
    expect(h.kills).toEqual([[700, "SIGTERM"], [700, "SIGKILL"]]);
    expect(h.logs.some((l) => l.includes("pid 700") && l.includes("leftover") && l.includes("/tmp/deleted-wt/"))).toBe(true);
  });

  test("dry-run logs the plan and signals nothing", async () => {
    const h = harness({ enabled: true, dryRun: true });
    const r = await h.reaper.pass();
    expect(r.targets.map((t) => t.pid)).toEqual([700]);
    expect(h.kills).toEqual([]);
    expect(h.logs.some((l) => l.includes("dry-run"))).toBe(true);
  });

  test("swap rule acts only on the third consecutive high pass, one process", async () => {
    const h = harness({ enabled: true, dryRun: true });
    h.setSwap(95);
    expect((await h.reaper.pass()).targets.map((t) => t.reason)).toEqual(["leftover"]);
    expect((await h.reaper.pass()).targets.map((t) => t.reason)).toEqual(["leftover"]);
    const third = await h.reaper.pass();
    expect(third.targets.map((t) => [t.pid, t.reason])).toEqual([[700, "leftover"], [704, "swap-emergency"]]);
    expect(h.asked.tcp).toEqual([[704]]);
  });

  test("an unreadable process list is reported, not taken as clean", async () => {
    const h = harness({ enabled: true }, { snapshot: () => null });
    expect((await h.reaper.pass()).status).toBe("no-snapshot");
    expect(h.kills).toEqual([]);
  });

  test("lsof cwd output is read per process", () => {
    expect([...parseLsofCwd("p700\nfcwd\nn/tmp/gone\np701\nfcwd\nn/home/me\n")]).toEqual([[700, "/tmp/gone"], [701, "/home/me"]]);
  });
});

describe("process reaper boot wiring", () => {
  test("quiet mode keeps the reaper off: a copy of the DB never signals processes outside itself", () => {
    const src = readFileSync(join(import.meta.dir, "../boot/post-listen.ts"), "utf8");
    expect(src).toMatch(/if \(!quietSkip\("[^"]+"\)\) startProcessReaper\(/);
  });
});
