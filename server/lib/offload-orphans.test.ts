/**
 * @covers MACHINE-32
 */
import { describe, expect, it } from "bun:test";
/**
 * @covers MACHINE-32
 */
import { pickOrphans, sweepOffloadOrphans, type OffloadRound } from "./offload-orphans";

const HOUR = 3_600_000;
const NOW = 100 * HOUR;
const r = (name: string, ageH: number): OffloadRound => ({ name, path: `E:\\offload\\${name}`, mtimeMs: NOW - ageH * HOUR });

describe("pickOrphans", () => {
  it("keeps young rounds, rounds with a live process, and helper folders", () => {
    const rounds = [r("app_abc123", 5), r("app_def456", 0.1), r("web_0a1b2c", 9), r("pw-srv", 9)];
    const lines = ["cmd.exe /c cd E:/offload/web_0a1b2c && bun test"];
    expect(pickOrphans(rounds, lines, NOW, 60).map((o) => o.name)).toEqual(["app_abc123"]);
  });
});

describe("sweepOffloadOrphans", () => {
  it("does nothing without a declared root or time", async () => {
    const removed: string[] = [];
    const deps = { listRounds: async () => [r("app_abc123", 9)], commandLines: async () => [], remove: async (p: string) => void removed.push(p), now: () => NOW };
    expect((await sweepOffloadOrphans({ root: null, afterMin: 60 }, deps)).removed).toEqual([]);
    expect((await sweepOffloadOrphans({ root: "E:\\offload", afterMin: null }, deps)).removed).toEqual([]);
    expect(removed).toEqual([]);
  });
  it("removes orphans and reports a failed removal", async () => {
    const deps = {
      listRounds: async () => [r("a_abc123", 9), r("b_abc123", 9)],
      commandLines: async () => [],
      remove: async (p: string) => { if (p.includes("b_")) throw new Error("busy"); },
      now: () => NOW,
    };
    expect(await sweepOffloadOrphans({ root: "E:\\offload", afterMin: 60 }, deps)).toEqual({ removed: ["a_abc123"], failed: ["b_abc123"] });
  });
});
