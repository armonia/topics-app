import { describe, expect, test } from "bun:test";
import { formatPortsInUse, portsInUse, projectLabel } from "./occupied-ports";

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
