/**
 * @covers KANBAN-OTHER-BY-PROJECT-01
 */
import { describe, expect, test } from "bun:test";
import { projectForCwd, summarizeFleet, type PsRow } from "./fleet-summary";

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
});
