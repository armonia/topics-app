/**
 * The machine's load as a tree: levels that sum, the unattributed row, the
 * window's CPU, sub-agents and channels told apart. @covers USAGE-37
 */
import { describe, expect, test } from "bun:test";
import { createConsumptionTree, type ConsumptionTreeDeps, type TreeTable } from "./consumption-tree";
import { createSessionConsumption, type ConsumptionDeps, type ConsumptionTopic } from "./session-consumption";
import type { ConsumptionNode } from "../../shared/consumption-tree";

const CHAT = "topic:cccccccc";
const CHILD = "topic:dddddddd";
const CHANNEL: ConsumptionTopic = { id: "cccccccc-1", name: "Support", projectPath: "/work/site", model: null, icon: "Discord" };

type Proc = [pid: number, ppid: number, cpuSeconds: number, memMB: number, command: string];

/** Two readings 10 s apart on a 4-core machine: 40 core-seconds, `busy` of them spent. */
function tables(before: Proc[], after: Proc[], busy = 20, children?: [Map<number, number>, Map<number, number>]): TreeTable[] {
  const table = (at: number, procs: Proc[], ticks: { busy: number; total: number }, childSeconds: Map<number, number> | null): TreeTable => ({
    at, ticks, childSeconds, cores: 4, roots: [{ id: "server", pid: 100 }],
    rows: procs.map(([pid, ppid, cpuSeconds, memMB, command]) => ({ pid, ppid, cpuSeconds, memKB: memMB * 1024, command })),
  });
  return [
    table(1_000_000, before, { busy: 0, total: 0 }, children?.[0] ?? null),
    table(1_010_000, after, { busy: busy * 100, total: 4000 }, children?.[1] ?? null),
  ];
}

function rig(readings: TreeTable[], sessions: Partial<ConsumptionDeps> = {}, tree: Partial<ConsumptionTreeDeps> = {}) {
  let i = 0;
  const consumption = createSessionConsumption({
    now: () => 2_000_000, table: async () => null,
    tasks: () => [], terminals: () => [], cliPids: () => [{ sessionKey: CHAT, pid: 200 }], nativeCommands: () => [{ sessionKey: CHAT, pid: 999_999 }],
    scriptOwners: () => [], unownedScripts: () => [], usageOf: () => null,
    topicsBySessionKey: () => new Map([[CHAT, CHANNEL]]), projectName: () => "Site", remoteMachineName: () => null,
    ...sessions,
  });
  return createConsumptionTree({
    consumption, table: async () => readings[Math.min(i++, readings.length - 1)]!, memoryUsedMB: async () => 1000,
    startedAt: () => null, quota: () => ({ [CHANNEL.id]: 3.5 }), queuedCommands: () => [], queuedCards: () => [], isCloud: (m) => m === "Claude",
    ...tree,
  });
}

const find = (n: ConsumptionNode, id: string): ConsumptionNode | undefined =>
  n.id === id ? n : n.children.map((c) => find(c, id)).find(Boolean);
const addsUp = (n: ConsumptionNode): void => {
  const here = n.children.filter((c) => c.elsewhere === null && c.cpuPct !== null);
  if (here.length && n.kind !== "machine") expect(n.cpuPct!).toBeCloseTo(here.reduce((s, c) => s + c.cpuPct!, 0), 1);
  n.children.forEach(addsUp);
};

const SERVER: Proc = [100, 1, 0, 50, "bun server.ts"];
const CLI: Proc = [200, 100, 0, 200, "claude"];
const BROWSER: Proc = [900, 1, 0, 300, "/usr/bin/firefox"];

describe("the consumption tree", () => {
  test("the branches and the unattributed row make the machine's total, and every level sums its children", async () => {
    const svc = rig(tables(
      [SERVER, CLI, BROWSER],
      // In 10 s: the CLI 2 s, a command born inside the window 8 s, the browser 6 s; the machine counted 20 s.
      [SERVER, [200, 100, 2, 200, "claude"], [201, 200, 8, 100, "bash -c bun test"], [900, 1, 6, 300, "/usr/bin/firefox"]],
    ));
    const first = await svc.read();
    expect(first.root!.cpuPct).toBeNull();
    const { root, windowS } = await svc.read();
    expect(windowS).toBe(10);
    expect(root!.cpuPct).toBe(50);
    expect(root!.children.map((c) => [c.kind, c.cpuPct])).toEqual([["topics", 25], ["other", 15], ["unattributed", 10]]);
    expect(root!.children.at(-1)!.memMB).toBe(1000 - 350 - 300);
    addsUp(root!);
    const chat = find(root!, CHAT)!;
    expect(chat).toMatchObject({ kind: "channel", title: "Support", quotaPct: 3.5, cpuPct: 25, state: "working" });
    expect(find(chat, "cmd:201")).toMatchObject({ cpuPct: 20, title: "bash -c bun test" });
  });

  test("an answer with no CPU asks for a new table, and one with it takes the shared one again", async () => {
    const asked: Array<number | undefined> = [];
    const readings = tables([SERVER], [SERVER]);
    const svc = rig(readings, {}, { table: async (maxAgeMs) => readings[Math.min(asked.push(maxAgeMs), readings.length) - 1]! });
    expect((await svc.read()).windowS).toBeNull();
    expect((await svc.read()).windowS).toBe(10);
    await svc.read();
    expect(asked).toEqual([undefined, 1_000, undefined]);
  });

  test("a process that ended inside the window is billed to whoever reaped it, once", async () => {
    // pid 202 had used 3 s at the first reading and 5 s when it ended: the CLI's children counter grows by 5.
    const svc = rig(tables(
      [SERVER, CLI, [202, 200, 3, 10, "tsc"]], [SERVER, CLI], 2,
      [new Map([[200, 0], [202, 0]]), new Map([[200, 5]])],
    ));
    await svc.read();
    const { root } = await svc.read();
    expect(find(root!, `${CHAT}:agent:200:ended`)).toMatchObject({ kind: "ended", cpuPct: 5 });
    expect(find(root!, CHAT)!.cpuPct).toBe(5);
  });

  test("a sub-agent has a row under its session, and work on another machine is marked and not added", async () => {
    const svc = rig(tables(
      [SERVER, CLI], [SERVER, CLI, [300, 100, 4, 40, "bash -c make"]],
    ), {
      nativeCommands: () => [{ sessionKey: CHILD, pid: 300 }],
      subagents: () => [
        { key: CHILD, parentKey: CHAT, name: "reviewer", startedAt: 5, machine: null },
        { key: "far", parentKey: CHAT, name: "builder", startedAt: 6, machine: "Claude" },
      ],
    });
    await svc.read();
    const { root } = await svc.read();
    const chat = find(root!, CHAT)!;
    expect(find(chat, `sub:${CHILD}`)).toMatchObject({ kind: "subagent", title: "reviewer", cpuPct: 10, startedAt: 5 });
    expect(find(chat, "sub:far")).toMatchObject({ elsewhere: "cloud" });
    expect(find(chat, "sub:far")!.cpuPct).toBeNull();
    addsUp(root!);
  });

  test("a sub-agent sent elsewhere that still runs a process here keeps its CPU in the session's sum", async () => {
    const svc = rig(tables([SERVER, CLI], [SERVER, CLI, [300, 100, 4, 40, "git bundle create"]]), {
      nativeCommands: () => [{ sessionKey: CHILD, pid: 300 }],
      subagents: () => [{ key: CHILD, parentKey: CHAT, name: "builder", startedAt: 5, machine: "Claude" }],
    });
    await svc.read();
    const { root } = await svc.read();
    expect(find(root!, `sub:${CHILD}`)).toMatchObject({ elsewhere: null, cpuPct: 10 });
    expect(find(root!, CHAT)!.cpuPct).toBe(10);
    expect(find(root!, "unattributed")!.cpuPct).toBe(40);
  });

  test("with no reading of ended processes the residue is left unexplained", async () => {
    const svc = rig(tables([SERVER, CLI], [SERVER, CLI]));
    await svc.read();
    const { root } = await svc.read();
    expect(find(root!, "unattributed")).toMatchObject({ cpuPct: 50, children: [] });
  });

  test("a command in line for a slot reads queued on its row and on its session; a branch can be asked alone", async () => {
    const same: Proc[] = [SERVER, CLI, [201, 200, 0, 5, "bun test"]];
    const svc = rig(tables(same, same, 0), {}, {
      queuedCommands: () => [{ pid: 201, position: 2 }],
      queuedCards: () => [{ id: "k1", title: "Waiting card", project: "Site", boardId: "b", position: 1, code: "memory" }],
    });
    await svc.read();
    const branch = (await svc.read(CHAT)).root!;
    expect(branch).toMatchObject({ id: CHAT, state: "queued", reason: { code: "check-slot", position: 2 } });
    expect(find((await svc.read()).root!, "card:k1")).toMatchObject({ state: "queued", reason: { code: "memory", position: 1 } });
  });

  test("the rows never add up past the measured total, and say by how much they would have", async () => {
    // 30 s of processes against 20 s counted by the machine.
    const svc = rig(tables([SERVER, CLI, BROWSER], [SERVER, [200, 100, 18, 200, "claude"], [900, 1, 12, 300, "/usr/bin/firefox"]]));
    await svc.read();
    const { root, overPct } = await svc.read();
    expect(overPct).toBe(25);
    expect(root!.children.reduce((s, c) => s + c.cpuPct!, 0)).toBeCloseTo(50, 1);
    expect(find(root!, "unattributed")!.cpuPct).toBe(0);
    addsUp(root!);
  });

  test("an orphan reaped by an adopter higher up does not bring its whole life into the window", async () => {
    // A shell and its child end together: the child had used 30 s before the window and 1 s in it,
    // and it is the adopter above the server that collects all 31.
    const INIT: Proc = [1, 0, 0, 1, "/sbin/init"];
    const ADOPTER: Proc = [50, 1, 0, 1, "systemd --user"];
    const server: Proc = [100, 50, 0, 50, "bun server.ts"];
    const svc = rig(tables(
      [INIT, ADOPTER, server, CLI, [400, 200, 0, 1, "bash"], [401, 400, 30, 10, "tsc"]],
      [INIT, ADOPTER, server, CLI], 2,
      [new Map([[1, 0], [50, 0], [100, 0], [200, 0], [400, 0], [401, 0]]), new Map([[1, 0], [50, 31], [100, 0], [200, 0]])],
    ));
    await svc.read();
    const { root, overPct } = await svc.read();
    expect(overPct).toBe(0);
    expect(find(root!, "program:systemd")!.cpuPct).toBe(2.5);
  });

  test("a process that ends while the table is being read is counted once", async () => {
    // `ps` still listed pid 202 with 5 s; by the time its counters were asked, the CLI had reaped it.
    const svc = rig(tables(
      [SERVER, CLI, [202, 200, 3, 10, "tsc"]], [SERVER, CLI, [202, 200, 5, 10, "tsc"]], 2,
      [new Map([[200, 0], [202, 0]]), new Map([[200, 5]])],
    ));
    await svc.read();
    const { root } = await svc.read();
    expect(find(root!, CHAT)!.cpuPct).toBe(5);
  });

  test("a command line shown on a row has its secrets masked", async () => {
    const line = "deploy --token abc123 --api-key=k9 REGION_KEY=zz9 postgres://app:pw1@db/x";
    const run: Proc = [201, 200, 1, 10, line];
    const svc = rig(tables([SERVER, CLI, run], [SERVER, CLI, run]));
    await svc.read();
    const { root } = await svc.read();
    const title = find(root!, "cmd:201")!.title!;
    for (const secret of ["abc123", "k9", "zz9", "pw1"]) expect(title).not.toContain(secret);
    expect(title).toContain("postgres://app:");
  });
});
