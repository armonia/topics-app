/** @covers KANBAN-78 */
import { describe, expect, test } from "bun:test";
import { parseNiceTable, pidsToDemote, sweepFleetNice } from "./fleet-nice-sweep";

const table = parseNiceTable("1 0 0\n10 1 15\n11 10 0\n12 11 0\n13 11 15\n20 1 0\nbad line\n");

describe("fleet nice sweep", () => {
  test("parses rows and skips junk", () => expect(table.length).toBe(6));
  test("demotes only undemoted descendants of the CLI roots", () => {
    expect(pidsToDemote(table, [10], new Set()).sort()).toEqual([11, 12]);
  });
  test("keeps excluded pids", () => {
    expect(pidsToDemote(table, [10], new Set([12]))).toEqual([11]);
  });
  test("sweep renices and counts; no roots means no ps read", async () => {
    const done: number[] = [];
    let reads = 0;
    const deps = { readTable: async () => { reads++; return table; }, cliPids: () => [10], demote: (p: number) => { done.push(p); }, keep: new Set<number>() };
    expect(await sweepFleetNice(deps)).toBe(2);
    expect(done.sort()).toEqual([11, 12]);
    expect(await sweepFleetNice({ ...deps, cliPids: () => [] })).toBe(0);
    expect(reads).toBe(1);
  });
});
