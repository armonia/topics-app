/**
 * WHAT EVERY CARD USES ON THIS MACHINE, CHECK OR NO CHECK, IN ONE SAMPLE.
 *
 * Until now a card had a measured tree only while its pre-review checks ran
 * (`card-memory-peaks.ts` reads the check runner's root pid). A card at rest
 * still holds processes: on the native runtime its turn runs in a `bun`
 * process of its own (`providers/native/turn-host.ts`, spawned by the AI
 * broker with the worktree as cwd, ~45 MB resident on Linux, measured in
 * `bench/card-rest-weight.ts`), and an agent's background command or a
 * preview server stand in the same worktree. None of them is a child of the
 * check runner, and the turn host is not even a child of the server.
 *
 * SO A PROCESS BELONGS TO THE CARD WHOSE WORKTREE IT STANDS IN. One walk over
 * the shared two-second process table (`processTableSnapshot`), one kernel
 * reading per process (`proc-resources.ts`): a process whose cwd is inside a
 * worktree roots that card's tree, and its descendants come along wherever
 * they `cd`. A process inside two worktrees (nested paths) goes to the
 * deepest. Memory is summed as it is now; CPU and disk are rates, the delta of
 * the cumulative counters of a pid seen in both samples over the wall time
 * between them (a pid first seen now counts its whole life, which began inside
 * the interval unless it just moved into the worktree).
 *
 * NETWORK IS THE MACHINE'S, NOT THE CARD'S: no kernel counts bytes per process
 * for a non-root reader. The interface counters ride along in the same reading
 * and the board says what they are.
 *
 * THE COST IS MEASURED AND DECLARED. Every sample times itself; the board gets
 * the last and the median wall time, the processes read, and the share of one
 * core that makes at the sampling interval. Never a monitoring process per
 * card, never a `ps` per card.
 */
import { processTableSnapshot } from "../lib/process-tree";
import { procReader, readNetCounters, type NetCounters, type ProcReader } from "../lib/proc-resources";
import type { CardResources, CardResourcesReading } from "../../shared/card-live-weight";

/** One sample every ten seconds: a card's work changes over minutes, and ten samples a minute cost what is declared. */
export const CARD_RESOURCES_EVERY_MS = 10_000;
/** Samples the median cost is taken over. */
const COST_KEPT = 30;
const TOP_PROCS = 5;

/** A worktree on this machine and the card it belongs to (null: no card, not reported). */
export interface WatchedWorktree { absPath: string; taskId: string | null }

export interface CardResourceDeps {
  /** ppid → children, the shared two-second table. */
  table: () => Promise<ReadonlyMap<number, readonly number[]>>;
  reader: ProcReader;
  /** The worktrees whose processes are attributed. Called once per sample. */
  worktrees: () => readonly WatchedWorktree[];
  net: () => Promise<NetCounters | null>;
  now?: () => number;
  /** Wall clock for the sample's own cost, ms. */
  clock?: () => number;
  everyMs?: number;
  /** The server's own pid: never a card's, whatever its cwd. */
  selfPid?: number;
}

interface Prev { at: number; cpuNs: Map<number, number>; disk: Map<number, { r: number; w: number }>; net: NetCounters | null }

const withSep = (p: string) => (p.endsWith("/") ? p : `${p}/`);

/** The card whose worktree holds `cwd`, the deepest when worktrees nest. */
export function ownerOfCwd(cwd: string, roots: readonly { dir: string; taskId: string }[]): string | null {
  let best: { len: number; taskId: string } | null = null;
  const c = withSep(cwd);
  for (const r of roots) {
    if (c.startsWith(r.dir) && (!best || r.dir.length > best.len)) best = { len: r.dir.length, taskId: r.taskId };
  }
  return best?.taskId ?? null;
}

function median(values: readonly number[]): number {
  if (!values.length) return 0;
  const v = [...values].sort((a, b) => a - b);
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid]! : (v[mid - 1]! + v[mid]!) / 2;
}

export function createCardResourceSampler(deps: CardResourceDeps) {
  const now = deps.now ?? Date.now;
  const clock = deps.clock ?? (() => performance.now());
  const everyMs = deps.everyMs ?? CARD_RESOURCES_EVERY_MS;
  const costs: number[] = [];
  let prev: Prev | null = null;
  let latest: CardResourcesReading | null = null;

  async function sample(): Promise<CardResourcesReading> {
    const at = now();
    // The table and the network come first: their wait is not the sampler's work.
    const [table, net] = await Promise.all([deps.table(), deps.net().catch(() => null)]);
    const t0 = clock();
    const roots = deps.worktrees()
      .filter((w): w is { absPath: string; taskId: string } => !!w.taskId && !!w.absPath)
      .map((w) => ({ dir: withSep(w.absPath), taskId: w.taskId }));

    const pids = new Set<number>();
    for (const [ppid, kids] of table) {
      if (ppid > 0) pids.add(ppid);
      for (const k of kids) pids.add(k);
    }
    const parent = new Map<number, number>();
    for (const [ppid, kids] of table) for (const k of kids) parent.set(k, ppid);

    // One kernel reading per process, then the owner: its own cwd, else the nearest owned ancestor.
    const readings = new Map<number, ReturnType<ProcReader["read"]>>();
    const direct = new Map<number, string>();
    if (roots.length > 0) {
      for (const pid of pids) {
        if (pid === deps.selfPid) continue;
        const r = deps.reader.read(pid);
        readings.set(pid, r);
        const owner = r.cwd ? ownerOfCwd(r.cwd, roots) : null;
        if (owner) direct.set(pid, owner);
      }
    }
    const ownerOf = (pid: number): string | null => {
      let p: number | undefined = pid;
      for (let hops = 0; p != null && p > 1 && hops < 64; hops++) {
        if (p === deps.selfPid) return null;
        const o = direct.get(p);
        if (o) return o;
        p = parent.get(p);
      }
      return null;
    };

    const elapsedS = prev ? Math.max(0.001, (at - prev.at) / 1000) : null;
    const cpuNs = new Map<number, number>();
    const disk = new Map<number, { r: number; w: number }>();
    const cards = new Map<string, CardResources & { cpuNsDelta: number; readDelta: number; writeDelta: number }>();
    for (const [pid, r] of readings) {
      const taskId = ownerOf(pid);
      if (!taskId) continue;
      let card = cards.get(taskId);
      if (!card) {
        card = { taskId, procs: 0, memMB: 0, cpuPct: 0, diskReadKBs: 0, diskWriteKBs: 0, top: [], cpuNsDelta: 0, readDelta: 0, writeDelta: 0 };
        cards.set(taskId, card);
      }
      card.procs++;
      const memMB = (r.memKB ?? 0) / 1024;
      card.memMB += memMB;
      card.top.push({ pid, name: r.name, memMB: Math.round(memMB) });
      if (r.cpuNs != null) {
        cpuNs.set(pid, r.cpuNs);
        const before = prev?.cpuNs.get(pid);
        card.cpuNsDelta += Math.max(0, r.cpuNs - (before ?? 0));
      }
      if (r.diskReadBytes != null && r.diskWriteBytes != null) {
        disk.set(pid, { r: r.diskReadBytes, w: r.diskWriteBytes });
        const before = prev?.disk.get(pid);
        card.readDelta += Math.max(0, r.diskReadBytes - (before?.r ?? 0));
        card.writeDelta += Math.max(0, r.diskWriteBytes - (before?.w ?? 0));
      }
    }

    const out: CardResources[] = [...cards.values()].map(({ cpuNsDelta, readDelta, writeDelta, ...c }) => ({
      ...c,
      memMB: Math.round(c.memMB),
      // The first sample has no interval: rates start at the second one.
      cpuPct: elapsedS == null ? 0 : Math.round((cpuNsDelta / 1e9 / elapsedS) * 100),
      diskReadKBs: elapsedS == null ? 0 : Math.round(readDelta / 1024 / elapsedS),
      diskWriteKBs: elapsedS == null ? 0 : Math.round(writeDelta / 1024 / elapsedS),
      top: c.top.sort((a, b) => b.memMB - a.memMB).slice(0, TOP_PROCS),
    })).sort((a, b) => b.memMB - a.memMB);

    const netRate = elapsedS != null && net && prev?.net
      ? { rxKBs: Math.max(0, Math.round((net.rxBytes - prev.net.rxBytes) / 1024 / elapsedS)), txKBs: Math.max(0, Math.round((net.txBytes - prev.net.txBytes) / 1024 / elapsedS)) }
      : null;
    prev = { at, cpuNs, disk, net };

    const ms = Math.max(0, clock() - t0);
    costs.push(ms);
    if (costs.length > COST_KEPT) costs.shift();
    const p50 = median(costs);
    latest = {
      at,
      cards: out,
      net: netRate,
      cost: {
        everyMs,
        lastMs: Math.round(ms * 10) / 10,
        p50Ms: Math.round(p50 * 10) / 10,
        cpuSharePct: Math.round((p50 / everyMs) * 10_000) / 100,
        pidsRead: readings.size,
        platform: deps.reader.platform,
      },
    };
    return latest;
  }

  return {
    sample,
    latest: () => latest,
  };
}

let shared: ReturnType<typeof createCardResourceSampler> | null = null;

/** Boot wiring: the one sampler of this server, on the real kernel. */
export function startCardResourceSampler(worktrees: () => readonly WatchedWorktree[], everyMs = CARD_RESOURCES_EVERY_MS): () => void {
  shared = createCardResourceSampler({
    table: processTableSnapshot,
    reader: procReader(),
    worktrees,
    net: readNetCounters,
    everyMs,
    selfPid: process.pid,
  });
  const s = shared;
  const timer = setInterval(() => { void s.sample().catch(() => { /* a missed sample, never a fault */ }); }, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** The latest reading for the capacity payload; null before the first sample or without the sampler. */
export function latestCardResources(): CardResourcesReading | null {
  return shared?.latest() ?? null;
}
