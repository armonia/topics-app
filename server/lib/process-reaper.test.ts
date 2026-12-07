/**
 * The opt-in process reaper rule: who may be signalled, and above all who may not.
 *
 * @covers MACHINE-27
 */
import { describe, expect, test } from "bun:test";
import {
  DEFAULT_PROCESS_REAPER_SETTINGS,
  MAX_LEFTOVERS_PER_PASS,
  normalizeProcessReaperSetting,
  parseElapsed,
  parseProcessReaperSettings,
  parsePsRows,
  planProcessReap,
  swapEmergency,
  type ProcRow,
  type ReapInput,
} from "./process-reaper";

const OWN_PID = 5000;
const UID = 501;
const ON = { ...DEFAULT_PROCESS_REAPER_SETTINGS, enabled: true };
const HOURS = 3600;

function row(p: Partial<ProcRow> & { pid: number }): ProcRow {
  return { ppid: 1, uid: UID, elapsedSec: 3 * HOURS, cpuPercent: 0, rssKb: 50_000, command: "node /tmp/wt/vite.js", ...p };
}

function input(p: Partial<ReapInput> = {}): ReapInput {
  return {
    rows: [], ownPid: OWN_PID, ownUid: UID, trackedPids: [], protectedPorts: [3333], listeners: [],
    cwdExists: new Map(), establishedTcp: new Map(), swapSamples: [], settings: ON, ...p,
  };
}

const GONE = (...pids: number[]) => new Map(pids.map((p) => [p, false] as const));
const BIG_KB = 7 * 1024 * 1024;

describe("leftovers", () => {
  test("an old idle orphan whose cwd is gone is a target, with its reason", () => {
    const t = planProcessReap(input({ rows: [row({ pid: 700 })], cwdExists: GONE(700) }));
    expect(t.map((x) => [x.pid, x.reason])).toEqual([[700, "leftover"]]);
    expect(t[0]!.command).toBe("node /tmp/wt/vite.js");
  });

  test("the default settings never kill anything", () => {
    const facts = input({
      rows: [row({ pid: 700 }), row({ pid: 701, rssKb: BIG_KB })],
      cwdExists: GONE(700, 701), establishedTcp: new Map([[701, 0]]), swapSamples: [99, 99, 99],
      settings: DEFAULT_PROCESS_REAPER_SETTINGS,
    });
    expect(planProcessReap(facts)).toEqual([]);
    expect(parseProcessReaperSettings(null).enabled).toBe(false);
  });

  test("kept: cwd still there, cwd unknown, too young, busy, not reparented", () => {
    const rows = [
      row({ pid: 701 }),
      row({ pid: 702 }),
      row({ pid: 703, elapsedSec: 30 * 60 }),
      row({ pid: 704, cpuPercent: 40 }),
      row({ pid: 705, ppid: 4242 }),
    ];
    const cwdExists = new Map<number, boolean>([[701, true], [703, false], [704, false], [705, false]]);
    expect(planProcessReap(input({ rows, cwdExists }))).toEqual([]);
  });

  test("never touched: other users, root, system binaries", () => {
    const rows = [
      row({ pid: 710, uid: 502 }),
      row({ pid: 711, uid: 0 }),
      row({ pid: 712, command: "/System/Library/CoreServices/thing" }),
      row({ pid: 713, command: "/usr/libexec/daemon" }),
    ];
    expect(planProcessReap(input({ rows, cwdExists: GONE(710, 711, 712, 713) }))).toEqual([]);
    expect(planProcessReap(input({ rows, cwdExists: GONE(710, 711, 712, 713), ownUid: 0 }))).toEqual([]);
  });

  test("never touched: this server, its ancestors, tracked trees and their descendants", () => {
    const rows = [
      row({ pid: 1 }),
      row({ pid: 900 }), // the shell that launched the server, reparented
      row({ pid: OWN_PID, ppid: 900 }),
      row({ pid: 720, ppid: OWN_PID }),
      row({ pid: 800 }), // a tracked root (a background command that went to init)
      row({ pid: 801, ppid: 800 }),
      row({ pid: 802, ppid: 801 }),
    ];
    const cwdExists = GONE(1, 900, OWN_PID, 720, 800, 801, 802);
    expect(planProcessReap(input({ rows, cwdExists, trackedPids: [800] }))).toEqual([]);
    // Without the registry the same orphan root is a leftover: the shield is what keeps it.
    expect(planProcessReap(input({ rows, cwdExists })).map((t) => t.pid)).toEqual([800]);
  });

  test("never touched: a process listening on a port Topics knows", () => {
    const rows = [row({ pid: 730 }), row({ pid: 731 }), row({ pid: 800, ppid: OWN_PID })];
    const listeners = [{ pid: 730, port: 3333 }, { pid: 800, port: 5173 }, { pid: 731, port: 5173 }];
    expect(planProcessReap(input({ rows, listeners, cwdExists: GONE(730, 731) }))).toEqual([]);
  });

  test("at most MAX_LEFTOVERS_PER_PASS per pass", () => {
    const rows = Array.from({ length: MAX_LEFTOVERS_PER_PASS + 5 }, (_, i) => row({ pid: 1000 + i }));
    const t = planProcessReap(input({ rows, cwdExists: GONE(...rows.map((r) => r.pid)) }));
    expect(t.length).toBe(MAX_LEFTOVERS_PER_PASS);
  });
});

describe("swap emergency", () => {
  const heavy = (p: Partial<ProcRow> & { pid: number }) => row({ ppid: 4242, rssKb: BIG_KB, cpuPercent: 30, ...p });
  const HIGH = [90, 91, 92];

  test("needs the configured strikes, all measured and above the threshold", () => {
    expect(swapEmergency([90, 91], ON)).toBe(false);
    expect(swapEmergency([90, 80, 91], ON)).toBe(false);
    expect(swapEmergency([90, null, 91], ON)).toBe(false);
    expect(swapEmergency([10, 90, 91, 92], ON)).toBe(true);
  });

  test("kills at most ONE, the biggest idle dev server", () => {
    const rows = [heavy({ pid: 740, rssKb: BIG_KB }), heavy({ pid: 741, rssKb: BIG_KB * 2 }), heavy({ pid: 742, rssKb: BIG_KB * 3 })];
    const establishedTcp = new Map([[740, 0], [741, 0], [742, 4]]);
    const t = planProcessReap(input({ rows, establishedTcp, swapSamples: HIGH }));
    expect(t.map((x) => [x.pid, x.reason])).toEqual([[741, "swap-emergency"]]);
  });

  test("kept: small, connected, unknown connections, not a dev server, swap not sustained", () => {
    const rows = [
      heavy({ pid: 750, rssKb: 1024 * 1024 }),
      heavy({ pid: 751 }),
      heavy({ pid: 752 }),
      heavy({ pid: 753, command: "/Applications/Photo Editor.app/Contents/MacOS/editor" }),
    ];
    const establishedTcp = new Map([[750, 0], [751, 2], [753, 0]]);
    expect(planProcessReap(input({ rows, establishedTcp, swapSamples: HIGH }))).toEqual([]);
    expect(planProcessReap(input({ rows: [heavy({ pid: 754 })], establishedTcp: new Map([[754, 0]]), swapSamples: [90, 70, 92] }))).toEqual([]);
  });

  test("never touched: tracked agent trees, this server, other users", () => {
    const rows = [
      row({ pid: 800, ppid: OWN_PID, command: "bun run dev" }),
      heavy({ pid: 801, ppid: 800, command: "node /proj/node_modules/.bin/vite" }),
      heavy({ pid: OWN_PID, command: "bun server/index.ts" }),
      heavy({ pid: 802, uid: 502 }),
    ];
    const establishedTcp = new Map([[801, 0], [OWN_PID, 0], [802, 0]]);
    expect(planProcessReap(input({ rows, establishedTcp, swapSamples: HIGH }))).toEqual([]);
  });

  test("the pattern list is configurable", () => {
    const rows = [heavy({ pid: 760, command: "/opt/bin/myserver --port 9000" })];
    const establishedTcp = new Map([[760, 0]]);
    expect(planProcessReap(input({ rows, establishedTcp, swapSamples: HIGH }))).toEqual([]);
    const settings = { ...ON, devServerPatterns: ["myserver"] };
    expect(planProcessReap(input({ rows, establishedTcp, swapSamples: HIGH, settings })).map((t) => t.pid)).toEqual([760]);
  });
});

describe("parsing", () => {
  test("ps rows and elapsed times", () => {
    expect(parseElapsed("05:07")).toBe(307);
    expect(parseElapsed("02:05:07")).toBe(7507);
    expect(parseElapsed("3-02:05:07")).toBe(3 * 86400 + 7507);
    expect(parseElapsed("junk")).toBeNull();
    const rows = parsePsRows("  700     1   501  3-02:05:07   0.0  51200 node /tmp/x/vite.js --port 5173\nbad line\n");
    expect(rows).toEqual([{ pid: 700, ppid: 1, uid: 501, elapsedSec: 3 * 86400 + 7507, cpuPercent: 0, rssKb: 51200, command: "node /tmp/x/vite.js --port 5173" }]);
  });

  test("settings: bounds, invalid patterns dropped, enabled only when literally true", () => {
    const s = parseProcessReaperSettings(JSON.stringify({ enabled: "yes", swapPercent: 5, strikes: 2.6, devServerPatterns: ["ok", "(", 3] }));
    expect(s.enabled).toBe(false);
    expect(s.swapPercent).toBe(50);
    expect(s.strikes).toBe(3);
    expect(s.devServerPatterns).toEqual(["ok"]);
    expect(parseProcessReaperSettings("not json")).toEqual(DEFAULT_PROCESS_REAPER_SETTINGS);
    expect(normalizeProcessReaperSetting("[1]")).toBeNull();
    expect(JSON.parse(normalizeProcessReaperSetting('{"enabled":true,"dryRun":true}')!)).toMatchObject({ enabled: true, dryRun: true, leftoverMinAgeMinutes: 120 });
  });
});
