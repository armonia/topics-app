/**
 * @covers KANBAN-OTHER-BY-PROJECT-01
 */
import { describe, expect, test } from "bun:test";
import { fleetSlotBudget } from "../services/dispatch-capacity";
import { projectForCwd, summarizeFleet, type PsRow } from "../../scripts/lib/usage/fleet-summary";

const row = (pid: number, ppid: number, cpu: number, mb: number, command: string): PsRow =>
  ({ pid, ppid, rssKB: mb * 1024, cpu, cpuSeconds: 0, command });

describe("other processes pinned on a project by cwd", () => {
  const rows = [
    row(1, 0, 0, 1, "init"),
    row(10, 1, 0, 100, "server"),
    row(200, 1, 300, 3500, "next dev --turbopack"),
    row(201, 1, 100, 200, "chromium --headless"),
    row(202, 1, 50, 80, "python render.py"),
    row(203, 1, 20, 10, "idle-thing"),
  ];
  const cwds: Record<number, string> = {
    200: "/work/quadra/ui", 201: "/work/site", 202: "/elsewhere/art", 203: "/work/quadra",
  };
  const attribution = { cwdOf: (pid: number) => cwds[pid] ?? null, projectPaths: ["/work/quadra", "/work/site"] };
  const roots = [{ kind: "server" as const, pid: 10 }];

  test("groups foreign work under the project its cwd sits in", () => {
    const u = summarizeFleet(rows, roots, undefined, 1, [], [], undefined, attribution);
    expect(u.otherByProject).toEqual([
      { projectPath: "/work/quadra", processCount: 2, memoryMB: 3510, cpuPercent: 320 },
      { projectPath: "/work/site", processCount: 1, memoryMB: 200, cpuPercent: 100 },
    ]);
    // the rest (outside any project) stays only in the global figure
    expect(u.otherCpuPercent).toBeGreaterThanOrEqual(470);
  });

  test("without the rule nothing is attributed", () => {
    const u = summarizeFleet(rows, roots);
    expect(u.otherByProject).toEqual([]);
  });

  test("a sibling path with the same prefix is not the project", () => {
    expect(projectForCwd("/work/quadra-brand", ["/work/quadra"])).toBeNull();
    expect(projectForCwd("/work/quadra/a/b", ["/work/quadra", "/work/quadra/a"])).toBe("/work/quadra/a");
  });
  test("ten heavy foreign jobs close the admission gate: slots fall to the floor", () => {
    const heavy = Array.from({ length: 10 }, (_, i) => row(300 + i, 1, 100, 500, "playwright headless"));
    const all = [row(1, 0, 0, 1, "init"), row(10, 1, 0, 100, "server"), ...heavy];
    const attr = { cwdOf: () => "/work/site", projectPaths: ["/work/site"] };
    const u = summarizeFleet(all, roots, undefined, 1, [], [], undefined, attr);
    expect(u.otherByProject[0]?.processCount).toBe(10);
    // 10 jobs at 100% each on a 12 core box: the gate reads the same foreign CPU that is pinned on the project
    const free = fleetSlotBudget({ cores: 12, ourCoreUnits: 0, running: 0, otherCoreUnits: 0 });
    const busy = fleetSlotBudget({ cores: 12, ourCoreUnits: 0, running: 0, otherCoreUnits: u.otherCpuPercent / 100 });
    expect(busy.slots).toBeLessThan(free.slots);
  });
});
