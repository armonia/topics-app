/**
 * One sweep reads the group registry once and asks the kernel about each pid
 * at most once, however many runs are open.
 *
 * @covers SCHED-04
 */
import { describe, expect, test } from "bun:test";
import type { CommandProcessGroup } from "../lib/command-process-groups";
import { createRegistryRunner } from "./command-runner";

function groups(n: number): CommandProcessGroup[] {
  return Array.from({ length: n }, (_, i) => ({
    processId: `p${i}`, ownerKey: `job:j${i}`, cardId: null, topicId: null,
    pgid: 1000 + i, leaderPid: 1000 + i, leaderStartTime: `t${i}`, startedAt: "2026-01-01",
  }));
}

function setup(n: number) {
  const list = groups(n);
  const counts = { reads: 0, alive: new Map<number, number>(), identity: new Map<number, number>() };
  const bump = (m: Map<number, number>, k: number) => m.set(k, (m.get(k) ?? 0) + 1);
  const runner = createRegistryRunner({
    groupAlive: (pgid) => { bump(counts.alive, pgid); return true; },
    identityOf: (pid) => { bump(counts.identity, pid); return { pid, pgid: pid, startTime: `t${pid - 1000}` }; },
  }, { list: () => { counts.reads++; return list; } });
  return { runner, counts, list };
}

describe("a sweep round", () => {
  test("reads the registry once and probes each pid at most once", () => {
    const { runner, counts, list } = setup(89);
    runner.round!(() => {
      for (const g of list) expect(runner.life(g.processId)).toBe("alive");
      expect(runner.jobGroups()).toHaveLength(89);
    });
    expect(counts.reads).toBe(1);
    expect(Math.max(...counts.identity.values())).toBe(1);
    expect(Math.max(...counts.alive.values())).toBe(1);
  });

  test("outside a round every call reads afresh, and the next round asks again", () => {
    const { runner, counts } = setup(3);
    runner.life("p0");
    runner.life("p0");
    expect(counts.reads).toBe(2);
    runner.round!(() => runner.life("p0"));
    runner.round!(() => runner.life("p0"));
    expect(counts.identity.get(1000)).toBe(4);
  });
});
