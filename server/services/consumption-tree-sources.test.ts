/**
 * The work with no chat process to name it, read from the data its own producer
 * writes: ended commands, review checks, shared engines, detached jobs,
 * automations, cards waiting for a node. @covers USAGE-37
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConsumptionTree, type ConsumptionTreeDeps, type TreeTable } from "./consumption-tree";
import { createSessionConsumption, type ConsumptionDeps } from "./session-consumption";
import { runReviewChecks } from "./review-checks";
import { applyTurnEffects } from "../providers/native/turn-effects";
import { _resetServerJobs, listEndedJobs, trackServerJob, listServerJobs, type EndedJob } from "../../scripts/lib/bridge/server-jobs";
import { createSupervisedPids, nodeWaiters, projectOfFolder } from "../lib/consumption-sources";
import { procCwd } from "../../scripts/lib/usage/fleet-usage";
import { deriveQueueReason, NODE_UNREACHABLE_ERROR } from "../../shared/board-queue-reason";
import type { ConsumptionNode } from "../../shared/consumption-tree";

const CHAT = "topic:cccccccc";
const OTHER = "topic:eeeeeeee";
/** Long enough for the kernel to count it, short enough for a unit test. */
const BURN = "i=0; while [ $i -lt 200000 ]; do i=$((i+1)); done";

type Proc = [pid: number, ppid: number, cpuSeconds: number, command: string];

/** Two readings 10 s apart on a 4-core machine, around "now" so that real jobs fall inside. */
function tables(before: Proc[], after: Proc[], children?: [Map<number, number>, Map<number, number>]): TreeTable[] {
  const now = Date.now();
  const table = (at: number, procs: Proc[], busy: number, total: number, childSeconds: Map<number, number> | null): TreeTable => ({
    at, ticks: { busy, total }, childSeconds, cores: 4, roots: [{ id: "server", pid: process.pid }],
    rows: procs.map(([pid, ppid, cpuSeconds, command]) => ({ pid, ppid, cpuSeconds, memKB: 1024, command })),
  });
  return [table(now - 9_000, before, 0, 0, children?.[0] ?? null), table(now + 1_000, after, 2000, 4000, children?.[1] ?? null)];
}

async function read(readings: TreeTable[], sessions: Partial<ConsumptionDeps> = {}, tree: Partial<ConsumptionTreeDeps> = {}): Promise<ConsumptionNode> {
  let i = 0;
  const consumption = createSessionConsumption({
    now: () => Date.now(), table: async () => null,
    tasks: () => [], terminals: () => [], cliPids: () => [], nativeCommands: () => [],
    scriptOwners: () => [], unownedScripts: () => [], usageOf: () => null,
    topicsBySessionKey: () => new Map(), projectName: () => "Site", remoteMachineName: () => null,
    serverJobs: listServerJobs,
    ...sessions,
  });
  const svc = createConsumptionTree({
    consumption, table: async () => readings[Math.min(i++, readings.length - 1)]!, memoryUsedMB: async () => 1000,
    startedAt: () => null, quota: () => ({}), queuedCommands: () => [], queuedCards: () => [], isCloud: () => false,
    endedJobs: listEndedJobs,
    ...tree,
  });
  await svc.read();
  return (await svc.read()).root!;
}

const find = (n: ConsumptionNode, id: string): ConsumptionNode | undefined =>
  n.id === id ? n : n.children.map((c) => find(c, id)).find(Boolean);
const SERVER: Proc = [process.pid, 1, 0, "bun server.ts"];

/** What the server's children counter grows by when it reaps these jobs. */
const reapedBy = (jobs: readonly EndedJob[]): [Map<number, number>, Map<number, number>] =>
  [new Map([[process.pid, 0]]), new Map([[process.pid, jobs.reduce((s, j) => s + j.cpuSeconds!, 0)]])];

let dir = "";
// The register is process-wide: what an earlier test file ran is not ours.
beforeEach(_resetServerJobs);
const scratch = () => (dir = realpathSync(mkdtempSync(join(tmpdir(), "consumption-"))));
afterEach(() => {
  _resetServerJobs();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

describe("work the consumption tree has to name", () => {
  test("a chat's command that has already finished is billed to that chat, not to the engine", async () => {
    // The turn host runs a chat's commands and journals them: these are its two lines.
    const HOST = 400;
    const effects = applyTurnEffects(CHAT, () => {}, () => HOST);
    effects.apply({ e: "cmd_start", pid: 401, command: "bun test", at: Date.now() - 3_000 });
    effects.apply({ e: "cmd_end", pid: 401 });
    effects.close();
    expect(listEndedJobs()).toMatchObject([{ pid: 401, reaper: HOST, owner: { kind: "chat", sessionKey: CHAT }, cpuSeconds: null }]);
    const host: Proc = [HOST, process.pid, 0, "turn-host"];
    const root = await read(tables([SERVER, host], [SERVER, host], [new Map([[HOST, 0]]), new Map([[HOST, 8]])]));
    // 8 core-seconds in 10 s on 4 cores.
    expect(find(root, `${CHAT}:finished`)!.cpuPct).toBe(20);
    expect(find(root, "service")?.cpuPct ?? 0).toBeCloseTo(0, 1);
  });

  test("a card's review check has its row under the card", async () => {
    const runs = await runReviewChecks([{ name: "unit", cmd: BURN }], { cwd: scratch(), taskId: "k1", missingInstallRoots: () => [] });
    expect(runs.map((r) => r.ok)).toEqual([true]);
    const jobs = listEndedJobs();
    expect(jobs.map((j) => j.owner)).toEqual([{ kind: "card", taskId: "k1" }]);
    const root = await read(tables([SERVER], [SERVER], reapedBy(jobs)), {
      cardById: (id) => ({ id, text: "Fix the login", projectId: "p", model: null, machineId: null, assignedTopicId: null, inProgressAt: null, updatedAt: null, agentTokens: 0, awaitingAnswer: false, from: null }),
    });
    expect(find(root, "card:k1")).toMatchObject({ title: "Fix the login" });
    expect(find(root, "card:k1")!.cpuPct).toBeGreaterThan(0);
  });

  test("a shared engine is sliced between chats; what it runs for one of them is not", async () => {
    const root = await read(
      tables([SERVER, [301, process.pid, 0, "bash -c make"]], [[process.pid, 1, 4, "bun server.ts"], [301, process.pid, 8, "bash -c make"]]),
      { nativeCommands: () => [{ sessionKey: CHAT, pid: 999_998 }, { sessionKey: OTHER, pid: 999_999 }] },
    );
    // 4 engine seconds in a 10 s window on 4 cores, in two halves: 5 points each.
    expect(find(root, `${CHAT}:share:server`)!.cpuPct).toBe(5);
    expect(find(root, `${OTHER}:share:server`)!.cpuPct).toBe(5);
    expect(find(root, "cmd:301")).toMatchObject({ cpuPct: 20 });
    expect(find(find(root, "service")!, "cmd:301")).toBeDefined();
  });

  test("a job left detached is under the project of its folder", async () => {
    const project = join(scratch(), "site");
    mkdirSync(project);
    const child = Bun.spawn(["sleep", "30"], { cwd: project });
    try {
      const job: Proc = [child.pid, 1, 0, "sleep 30"];
      const root = await read(tables([SERVER, job], [SERVER, [child.pid, 1, 4, "sleep 30"]]), {}, {
        projectOfPid: (pid) => {
          const cwd = procCwd(pid);
          return cwd ? projectOfFolder(cwd, [{ name: "Site", path: project }], join(dir, "worktrees")) : null;
        },
      });
      expect(find(root, "detached:Site")).toMatchObject({ kind: "detached", cpuPct: 10 });
      expect(find(find(root, "project:Site")!, "detached:Site")).toBeDefined();
    } finally {
      child.kill();
    }
  });

  test("a service the system keeps running is not work left behind", async () => {
    // Same folder, same parent: only the service manager's own listing tells them apart.
    const procs: Proc[] = [SERVER, [501, 1, 0, "node site/server.js"], [502, 501, 0, "node site/worker.js"], [503, 1, 0, "sleep 30"]];
    const later = procs.map(([pid, ppid, , command]): Proc => [pid, ppid, pid === process.pid ? 0 : 4, command]);
    const root = await read(tables(procs, later), {}, {
      projectOfPid: () => "Site",
      supervisedPids: createSupervisedPids("darwin", async () => "PID\tStatus\tLabel\n501\t0\tdev.site.server\n-\t0\tdev.site.idle\n"),
    });
    const project = find(root, "project:Site")!;
    expect(find(project, "service:Site")).toMatchObject({ kind: "service", cpuPct: 20 });
    expect(find(project, "detached:Site")).toMatchObject({ kind: "detached", cpuPct: 10 });
  });

  test("a worktree kept for a project belongs to it, the deepest folder first", () => {
    const projects = [{ name: "Outer", path: "/work" }, { name: "Site", path: "/work/site/" }];
    expect(projectOfFolder("/work/site/src", projects, "/trees")).toBe("Site");
    expect(projectOfFolder("/trees/site/fix-login", projects, "/trees")).toBe("Site");
    expect(projectOfFolder("/elsewhere", projects, "/trees")).toBeNull();
  });

  test("what nobody's chat asked for has a row of its own", async () => {
    const end = trackServerJob(302, { kind: "automation", name: "scheduled delivery" });
    const root = await read(tables([SERVER, [302, process.pid, 0, "node send.js"]], [SERVER, [302, process.pid, 4, "node send.js"]]));
    end();
    expect(find(root, "automations")).toMatchObject({ kind: "automations", cpuPct: 10 });
    expect(find(root, "automation:scheduled delivery")).toMatchObject({ title: "scheduled delivery", cpuPct: 10 });
  });

  test("a card waiting for its node says so", async () => {
    const task = { status: "todo", parentTaskId: null, dispatchState: null, dispatchAttempts: 0, dispatchDeferredUntil: null, blockedByTaskId: null, blockedBy: null, machineId: "node-1" };
    const queueReason = deriveQueueReason({ ...task, dispatchError: NODE_UNREACHABLE_ERROR }, { now: new Date().toISOString(), dispatchOn: true } as unknown as Parameters<typeof deriveQueueReason>[1]);
    expect(queueReason?.kind).toBe("node_unreachable");
    const [waiter] = nodeWaiters([{ ...task, status: "todo" as const, queueReason, id: "k2" }], "here");
    expect(waiter?.id).toBe("k2");
    const root = await read(tables([SERVER], [SERVER]), {}, {
      queuedCards: () => [{ id: waiter!.id, title: "Waiting", project: "Site", boardId: "b", position: 1, code: "node" }],
    });
    expect(find(root, "card:k2")).toMatchObject({ state: "queued", reason: { code: "node", position: 1 } });
  });
});
