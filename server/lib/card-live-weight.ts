/**
 * THE LIVE WEIGHT OF EVERY CARD IN FLIGHT: memory, CPU and disk, measured.
 *
 * The admission used to price a running card at a figure (the board's median,
 * else the 4 GB list) and subtract only what its pre-review check tree showed.
 * Read on 17/12/2026 on a 32 GB Linux host: two CLI cards held 0.52 and
 * 0.59 GB each (agent, its MCP stdio server, its shells, its slice of the
 * server), and the admission reserved 4 GB for each of them.
 *
 * This ledger is the measure. It is fed on the dispatcher's 10 s beat from the
 * SAME process table the fleet reading already takes on that beat (one `ps`
 * per beat whatever the number of cards), attributed to cards by
 * `session-attribution.ts`: so it adds no process listing of its own. What it
 * adds is one disk counter read per process of a card (`proc_pid_rusage` on
 * macOS, `/proc/<pid>/io` on Linux), and its own bookkeeping. Both are timed
 * on every sample and kept here (`cost()`), so the price of measuring is a
 * number the board shows next to the weights, not a claim.
 *
 * Network is NOT sampled per card, on purpose: no platform gives per-process
 * byte counters cheaply (macOS needs `nettop`, a spawned process per reading;
 * Linux `/proc/<pid>/net/dev` is the whole namespace, not the process). The
 * design (`openspec/changes/card-live-weight/design.md`) says why it is not
 * worth its cost.
 *
 * In memory, like the check peaks: a restart empties it and a card with no
 * reading is priced as before, which is the conservative answer.
 */

/** One reading of one card, from the attributed process table. */
export interface CardLoadSample {
  taskId: string;
  /** Own processes plus the slices of shared ones, in MB. */
  memMB: number;
  /** % of the whole machine; null = not measured yet (no CPU base). */
  cpuPct: number | null;
  /** The card's own pids, for the disk counters. */
  pids: readonly number[];
}

import type { CardLiveWeight, SamplingCost } from "../../shared/card-live-weight";
export type { CardLiveWeight, SamplingCost };

/** A finished card is still readable for this long: the dispatcher may close its run after the card left the table. */
const FINISHED_KEPT_MS = 10 * 60_000;
/** A reading older than this is not a measure of the card any more: the sampler stopped, and the admission falls back to its price. */
export const LIVE_READING_MAX_AGE_MS = 2 * 60_000;
/** Readings the cost is averaged over. */
const COST_KEPT = 30;

/**
 * Cumulative bytes read plus written by a pid, or null when the platform cannot say.
 * Linux: `/proc/<pid>/io` (`read_bytes` + `write_bytes`, what reached the block layer).
 * macOS: `ri_diskio_bytesread` + `ri_diskio_byteswritten` of `rusage_info_v2`
 * (offsets 144 and 152 after the 16-byte uuid). Elsewhere: null.
 */
export const procDiskBytes: (pid: number) => number | null = (() => {
  if (process.platform === "linux") {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- sync read, called inside the beat
    const { readFileSync } = require("node:fs") as typeof import("node:fs");
    return (pid: number): number | null => {
      try {
        const text = readFileSync(`/proc/${pid}/io`, "utf8");
        const read = /^read_bytes:\s*(\d+)/m.exec(text);
        const write = /^write_bytes:\s*(\d+)/m.exec(text);
        if (!read || !write) return null;
        return Number(read[1]) + Number(write[1]);
      } catch { return null; }
    };
  }
  if (process.platform !== "darwin") return () => null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- bun:ffi loaded inside the try, so a runtime without it reads null
    const { dlopen, FFIType } = require("bun:ffi") as typeof import("bun:ffi");
    const lib = dlopen("/usr/lib/libSystem.dylib", {
      proc_pid_rusage: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
    });
    const buffer = new BigUint64Array(64);
    const view = new DataView(buffer.buffer);
    return (pid: number): number | null => {
      try {
        if (lib.symbols.proc_pid_rusage(pid, 2, buffer) !== 0) return null;
        return Number(view.getBigUint64(144, true) + view.getBigUint64(152, true));
      } catch { return null; }
    };
  } catch {
    return () => null;
  }
})();

export function createCardLiveWeights(deps: {
  now?: () => number;
  diskBytes?: (pid: number) => number | null;
} = {}) {
  const now = deps.now ?? Date.now;
  const diskBytes = deps.diskBytes ?? procDiskBytes;
  const live = new Map<string, CardLiveWeight>();
  const finished = new Map<string, CardLiveWeight>();
  /** The check tree of a card (its pre-review gates run under the server, not under the session): the ONE place a card's peaks live, next to the session's. */
  const checks = new Map<string, { mb: number; peakMB: number }>();
  let lastReadAt = -Infinity;
  let prevDisk = new Map<number, { bytes: number; at: number }>();
  const costs: { cpuMs: number; at: number }[] = [];

  const withChecks = (w: CardLiveWeight): CardLiveWeight => {
    const c = checks.get(w.taskId);
    return c ? { ...w, checkMB: Math.round(c.mb), checkPeakMB: Math.round(c.peakMB) } : w;
  };
  const max = (a: number | null, b: number | null): number | null => (a === null ? b : b === null ? a : Math.max(a, b));

  return {
    /**
     * One beat: the cards in the table now. A card absent from it left the
     * machine (finished, moved to a node): it is kept readable for a while,
     * then forgotten.
     */
    record(samples: readonly CardLoadSample[], readAt?: number): void {
      // `readAt` is the time of the process table the samples came from: a table
      // already recorded (the `ps` failed and the old one came back) is not a new reading.
      if (readAt !== undefined) {
        if (readAt <= lastReadAt) return;
        lastReadAt = readAt;
      }
      const at = readAt ?? now();
      const nextDisk = new Map<number, { bytes: number; at: number }>();
      const seen = new Set<string>();
      for (const s of samples) {
        if (!s.taskId || !Number.isFinite(s.memMB) || s.memMB < 0) continue;
        seen.add(s.taskId);
        let diskBytesPerSec: number | null = null;
        for (const pid of s.pids) {
          const bytes = diskBytes(pid);
          if (bytes === null) continue;
          nextDisk.set(pid, { bytes, at });
          const before = prevDisk.get(pid);
          if (!before || at <= before.at || bytes < before.bytes) continue;
          diskBytesPerSec = (diskBytesPerSec ?? 0) + ((bytes - before.bytes) * 1000) / (at - before.at);
        }
        const old = live.get(s.taskId) ?? finished.get(s.taskId);
        finished.delete(s.taskId);
        live.set(s.taskId, {
          taskId: s.taskId,
          memMB: s.memMB,
          peakMB: Math.max(old?.peakMB ?? 0, s.memMB),
          cpuPct: s.cpuPct,
          peakCpuPct: max(old?.peakCpuPct ?? null, s.cpuPct),
          diskBytesPerSec: diskBytesPerSec === null ? null : Math.round(diskBytesPerSec),
          peakDiskBytesPerSec: max(old?.peakDiskBytesPerSec ?? null, diskBytesPerSec === null ? null : Math.round(diskBytesPerSec)),
          samples: (old?.samples ?? 0) + 1,
          at,
        });
      }
      prevDisk = nextDisk;
      for (const [taskId, w] of live) {
        if (seen.has(taskId)) continue;
        live.delete(taskId);
        finished.set(taskId, w);
      }
      for (const [taskId, w] of finished) if (at - w.at > FINISHED_KEPT_MS) finished.delete(taskId);
    },

    /**
     * The card's weight for the ADMISSION: its reading on the last beats, null
     * when it was never read or the reading is older than `LIVE_READING_MAX_AGE_MS`
     * (the sampler stopped: the price list answers again).
     */
    get(taskId: string): CardLiveWeight | null {
      const w = live.get(taskId);
      if (!w || now() - w.at > LIVE_READING_MAX_AGE_MS) return null;
      return withChecks(w);
    },

    /** The highest session memory the card ever showed, even after it left (the weight meter's reading); null = read fewer than `minReadings` times. */
    lastPeakMB(taskId: string, minReadings = 1): number | null {
      const w = live.get(taskId) ?? finished.get(taskId);
      return w && w.samples >= minReadings ? w.peakMB : null;
    },

    /** Every card measured on the last beat, with the memory of its check tree when one runs. */
    list(): CardLiveWeight[] {
      return [...live.values()].map(withChecks);
    },

    /**
     * The footprint of the card's check tree right now, in MB; null when the
     * round ended (a cut round leaves no peak, only a completed one is
     * recorded in `card-memory-peaks.ts`).
     */
    noteCheckTree(taskId: string, mb: number | null): void {
      if (!taskId) return;
      if (mb === null || !Number.isFinite(mb) || mb <= 0) { checks.delete(taskId); return; }
      checks.set(taskId, { mb, peakMB: Math.max(checks.get(taskId)?.peakMB ?? 0, mb) });
    },

    /** The footprint of the card's check tree right now, in MB; null = none running. */
    checkTreeMB(taskId: string): number | null {
      return checks.get(taskId)?.mb ?? null;
    },

    /** @internal Test seam. */
    reset(): void {
      live.clear(); finished.clear(); checks.clear(); lastReadAt = -Infinity; prevDisk = new Map(); costs.length = 0;
    },

    /** The highest footprint the card's check tree showed in the round in flight, in MB; null = none running. */
    checkPeakMB(taskId: string): number | null {
      return checks.get(taskId)?.peakMB ?? null;
    },

    /** Every check tree running now, for the capacity reading. */
    checkTrees(): { taskId: string; memMB: number; peakMB: number }[] {
      return [...checks].map(([taskId, c]) => ({ taskId, memMB: Math.round(c.mb), peakMB: Math.round(c.peakMB) }));
    },

    /** The CPU time one reading took, as the sampler timed it. */
    noteCost(cpuMs: number): void {
      if (!Number.isFinite(cpuMs) || cpuMs < 0) return;
      costs.push({ cpuMs, at: now() });
      if (costs.length > COST_KEPT) costs.shift();
    },

    cost(cores: number): SamplingCost {
      if (costs.length === 0) return { samples: 0, cpuMsPerSample: null, coreSharePct: null, machinePct: null };
      const mean = costs.reduce((s, c) => s + c.cpuMs, 0) / costs.length;
      const span = costs.length > 1 ? (costs[costs.length - 1]!.at - costs[0]!.at) / (costs.length - 1) : null;
      const core = span && span > 0 ? (mean / span) * 100 : null;
      return {
        samples: costs.length,
        cpuMsPerSample: Math.round(mean * 100) / 100,
        coreSharePct: core === null ? null : Math.round(core * 1000) / 1000,
        machinePct: core === null ? null : Math.round((core / Math.max(1, cores)) * 1000) / 1000,
      };
    },
  };
}

export type CardLiveWeights = ReturnType<typeof createCardLiveWeights>;

/** The server's one ledger: the sampler writes it, the admission and the board read it. */
export const cardLiveWeights: CardLiveWeights = createCardLiveWeights();
