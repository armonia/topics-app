/**
 * Where the consumption tree's sources come from in the running server. Every
 * reading reuses what is already measured: the fleet's `ps` table, the ticks
 * and the reaped children read with it, the cached quota.
 */
import os from "node:os";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AppContext } from "../types";
import { parseLinuxMemory, readAvailableMemoryMbOffLoop } from "../lib/available-memory";
import { fleetCpuCores, getFleetUsage, lastFleetTable, procCwd, resolveFleetRoots, responsiblePid, setFleetTableProbe } from "../../scripts/lib/usage/fleet-usage";
import { createSupervisedPids, nodeWaiters, projectOfFolder } from "../lib/consumption-sources";
import { listEndedJobs } from "../../scripts/lib/bridge/server-jobs";
import { WORKTREE_ROOT_FOLDER } from "../../shared/worktree-settings";
import { processStartedAt } from "../../scripts/lib/bridge/process-times";
import { readChildCpuSeconds } from "../../scripts/lib/bridge/reaped-children-cpu";
import { projectLabel } from "../../shared/project-label";
import { projectIdForPath } from "../../shared/board";
import { sharedProjectQuotaAsync } from "../usage/project-quota";
import { CLOUD_NODE_HOST } from "../providers/claude-cloud/node";
import { sharedHeavySlotBroker } from "./heavy-slot-default";
import { createTaskService } from "./tasks";
import { createConsumptionTree, type ConsumptionTreeDeps } from "./consumption-tree";
import { getSessionConsumption } from "./session-consumption-wiring";

/** The children's CPU is read with each table only this long after the last look. */
const WATCHED_MS = 30_000;
/** On macOS the used memory costs a `vm_stat`: one per this long, not one per reading. */
const MAC_MEMORY_TTL_MS = 30_000;
/** The board's queue and a detached process's folder change rarely: read once per this long. */
const SLOW_TTL_MS = 15_000;

function liveDeps(ctx: AppContext): ConsumptionTreeDeps {
  const tasks = createTaskService(ctx.db);
  let watchedUntil = 0;
  setFleetTableProbe((rows) => {
    if (Date.now() > watchedUntil) return null;
    const out = new Map<number, number>();
    for (const r of rows) {
      const s = readChildCpuSeconds(r.pid);
      if (s !== null) out.set(r.pid, s);
    }
    return out;
  });

  let quota: Record<string, number> = {};
  let macMemory: { at: number; usedMB: number | null } | null = null;

  let folders = new Map<number, string | null>();
  let foldersAt = 0;
  let nodeCards: { at: number; cards: Array<{ id: string; title: string; boardId: string }> } | null = null;

  return {
    endedJobs: listEndedJobs,
    supervisedPids: createSupervisedPids(),
    projectOfPid(pid) {
      if (Date.now() - foldersAt > SLOW_TTL_MS) { folders = new Map(); foldersAt = Date.now(); }
      let found = folders.get(pid);
      if (found === undefined) {
        const cwd = procCwd(pid);
        found = cwd ? projectOfFolder(cwd, ctx.projectStore.list(), join(os.homedir(), ".topics", WORKTREE_ROOT_FOLDER)) : null;
        folders.set(pid, found);
      }
      return found;
    },
    consumption: getSessionConsumption(ctx),
    async table(maxAgeMs) {
      watchedUntil = Date.now() + WATCHED_MS;
      const fleet = await getFleetUsage(undefined, maxAgeMs);
      const t = lastFleetTable();
      if (!fleet.supported || !t) return null;
      return {
        at: t.at, ticks: t.ticks,
        rows: t.rows.map((r) => ({ pid: r.pid, ppid: r.ppid, memKB: r.footprintKB ?? r.rssKB, cpuSeconds: r.cpuSeconds, command: r.command })),
        childSeconds: t.probed as ReadonlyMap<number, number> | null,
        roots: resolveFleetRoots(t.rows, process.pid).map((r) => ({ id: r.kind, pid: r.pid })),
        cores: fleetCpuCores(),
        responsibleOf: responsiblePid,
      };
    },
    async memoryUsedMB() {
      const totalMB = os.totalmem() / 1024 / 1024;
      if (process.platform === "linux") {
        try {
          const free = parseLinuxMemory(readFileSync("/proc/meminfo", "utf8"));
          return free === null ? null : totalMB - free;
        } catch { return null; }
      }
      if (!macMemory || Date.now() - macMemory.at > MAC_MEMORY_TTL_MS) {
        const free = await readAvailableMemoryMbOffLoop();
        macMemory = { at: Date.now(), usedMB: free === null ? null : totalMB - free };
      }
      return macMemory.usedMB;
    },
    startedAt: processStartedAt,
    quota() {
      // Never waited for: the last reading serves, and a new one is prepared in its own worker.
      void sharedProjectQuotaAsync(ctx.db).then((r) => { if (r) quota = r.data.chatPoints24h ?? {}; }).catch(() => {});
      return quota;
    },
    queuedCommands() {
      return sharedHeavySlotBroker().status().waiting.flatMap((w, i) => (w.pid === null ? [] : [{ pid: w.pid, position: i + 1 }]));
    },
    queuedCards() {
      try {
        const names = new Map(ctx.projectStore.list().map((p) => [projectIdForPath(p.path), p.name]));
        if (!nodeCards || Date.now() - nodeCards.at > SLOW_TTL_MS) {
          const here = ctx.machineStore.upsertLocal().id;
          const todo = tasks.list({ scope: "all", status: "todo", rootsOnly: true });
          nodeCards = { at: Date.now(), cards: nodeWaiters(todo, here).map((t) => ({ id: t.id, title: t.text, boardId: t.projectId })) };
        }
        const row = (code: "memory" | "node") => (t: { id: string; title: string; boardId: string }, i: number) => ({
          ...t, code, project: projectLabel(t.boardId, names), position: i + 1,
        });
        const memory = tasks.queueCards(tasks.memoryWaiterIds()).filter((t) => t.queueable)
          .map((t) => ({ id: t.id, title: t.text, boardId: t.projectId })).map(row("memory"));
        const waiting = new Set(memory.map((c) => c.id));
        return [...memory, ...nodeCards.cards.filter((c) => !waiting.has(c.id)).map(row("node"))];
      } catch { return []; }
    },
    isCloud(machine) {
      try { return ctx.machineStore.list().some((m) => m.name === machine && m.hostname === CLOUD_NODE_HOST); } catch { return false; }
    },
  };
}

let service: ReturnType<typeof createConsumptionTree> | null = null;

/** One per process: the window's base is memory, and N viewers share one computation. */
export function getConsumptionTree(ctx: AppContext) {
  return (service ??= createConsumptionTree(liveDeps(ctx)));
}
