// @covers PORTS-IN-USE-01
import { describe, expect, test } from "bun:test";
import { formatPortsInUse, ownersFromTrees, ownServerPort, portsInUse, projectLabel } from "./occupied-ports";

const listener = (port: number, pid: number, command = "bun") => ({ port, pid, command, host: "127.0.0.1" });

describe("portsInUse", () => {
  test("attributes ports to the owning project and leaves system and own ports out", () => {
    const owners = new Map([[10, "/work/app/wt-a"], [11, String.raw`C:\work\app\wt-b`]]);
    const out = portsInUse(
      [listener(5173, 10), listener(3000, 11, "node"), listener(22, 1, "sshd"), listener(3333, 2), listener(9229, 99)],
      (pid) => owners.get(pid),
      3333,
    );
    expect(out.map((o) => [o.port, o.project])).toEqual([[3000, "app/wt-b"], [5173, "app/wt-a"], [9229, null]]);
  });
});

describe("formatPortsInUse", () => {
  test("empty list says nothing", () => {
    expect(formatPortsInUse([])).toBe("");
  });
  test("one line per port with the project, unknown owners named as such", () => {
    const text = formatPortsInUse([
      { port: 3000, host: "*", command: "node", project: "app/wt-a" },
      { port: 9229, host: "*", command: "node", project: null },
    ]);
    expect(text).toContain("3000 app/wt-a (node)");
    expect(text).toContain("9229 not launched by Topics (node)");
    expect(text).toContain("pick a free one");
  });
  test("projectLabel keeps the last two segments", () => {
    expect(projectLabel("/a/b/c/d")).toBe("c/d");
  });
});

describe("ownersFromTrees", () => {
  test("maps every pid of a tree to its project, first tree wins on a shared pid", () => {
    const owners = ownersFromTrees([
      { projectPath: "/work/app/wt-a", pids: [10, 11] },
      { projectPath: "/work/app/wt-b", pids: [11, 12] },
    ]);
    expect(owners.get(10)).toBe("/work/app/wt-a");
    expect(owners.get(11)).toBe("/work/app/wt-a");
    expect(owners.get(12)).toBe("/work/app/wt-b");
    expect(owners.get(99)).toBeUndefined();
  });
});

describe("ownServerPort", () => {
  test("reads BUN_PORT, falls back to 3333 when missing or not a number", () => {
    expect(ownServerPort({ BUN_PORT: "4100" })).toBe(4100);
    expect(ownServerPort({})).toBe(3333);
    expect(ownServerPort({ BUN_PORT: "abc" })).toBe(3333);
  });
});
