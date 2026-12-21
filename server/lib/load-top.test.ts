/**
 * @covers LOOPLAG-05
 * The load sensor: groups with their owner, one line per 5 minutes, silence below the threshold.
 */
import { describe, expect, it } from "bun:test";
import { createLoadTopReporter, parsePs, topGroups } from "./load-top";

const row = (pid: number, ppid: number, cpu: number, command: string) => `${pid} ${ppid} ${cpu.toFixed(1)} ${command}`;
const PS = [
  row(100, 1, 1, "/usr/bin/server"),
  row(200, 100, 50, "/usr/bin/git status"),
  row(201, 100, 40, "git diff"),
  row(410, 100, 10, "claude --x"),
  row(411, 410, 80, "/bin/bash -c build"),
  row(999, 1, 5, "other-thing"),
].join("\n");

describe("topGroups", () => {
  it("groups by command and owner, top by CPU", () => {
    const g = topGroups(parsePs(PS), 100, [{ sessionKey: "s1", pid: 410 }]);
    expect(g.find((x) => x.command === "bash")).toMatchObject({ owner: "session:s1", count: 1, cpu: 80 });
    expect(g.find((x) => x.command === "git")).toMatchObject({ count: 2, cpu: 90, owner: "server" });
    expect(g.find((x) => x.command === "other-thing")?.owner).toBe("other");
  });
});

describe("createLoadTopReporter", () => {
  const run = async (loads: number[], stepMs: number) => {
    const lines: string[] = [];
    let t = 0;
    const report = createLoadTopReporter({ log: (l) => lines.push(l), readPs: async () => PS, now: () => t, serverPid: 100, sessions: () => [] });
    for (const l of loads) { report(l); await new Promise((r) => setTimeout(r, 5)); t += stepMs; }
    return lines;
  };
  it("writes a line at load1 300, and at most one in 5 minutes", async () => {
    const lines = await run([300, 300, 300, 300], 60_000);
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain("[LOAD-TOP] load1=300.00");
    expect(lines[0]).toContain("git x2:90%:server");
  });
  it("writes again after 5 minutes", async () => {
    expect((await run([300, 300], 301_000)).length).toBe(2);
  });
  it("is silent at or below 24", async () => {
    expect((await run([24, 10], 1000)).length).toBe(0);
  });
});
