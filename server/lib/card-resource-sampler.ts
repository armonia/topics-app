/**
 * CPU, DISK AND NETWORK OF A CARD'S PROCESS TREE, ONE LIGHT SAMPLE.
 *
 * Memory is already read per tree (`card-memory-peaks.ts`). This adds the other
 * three resources with the same rule: one reading every few seconds over the
 * pid set the shared two-second process snapshot already gives, never a
 * monitoring process per card.
 *
 * Sources (Linux): `/proc/<pid>/stat` (utime + stime in clock ticks),
 * `/proc/<pid>/io` (read_bytes, write_bytes: the bytes that really hit the
 * disk). The network has no per-process counter in the kernel, so it is read
 * per machine from `/proc/net/dev` (loopback excluded). On other platforms the
 * fields are `null`: not measured, which is not the same as zero.
 *
 * THE COST IS MEASURED AND PUBLISHED: every sample times itself
 * (`samplerCost()`), so the number on screen is the number the sampler spends.
 */
import { readFileSync } from "node:fs";
import { getDescendantPids } from "./process-tree";

const CLOCK_TICKS_PER_SEC = 100; // USER_HZ, fixed at 100 on every Linux the app runs on

export interface RawUsage {
  /** Total CPU time of the tree in seconds, or null when unreadable. */
  cpuSeconds: number | null;
  diskReadBytes: number | null;
  diskWriteBytes: number | null;
}

export interface CardUsage {
  cpuPct: number | null;
  diskReadKBs: number | null;
  diskWriteKBs: number | null;
}

/** utime + stime of a `/proc/<pid>/stat` line, in seconds. The comm field may hold spaces and parentheses, so parse from the LAST `)`. */
export function parseProcStatCpuSeconds(stat: string): number | null {
  const end = stat.lastIndexOf(")");
  if (end < 0) return null;
  const f = stat.slice(end + 2).split(" ");
  // After comm: state(0) ppid(1) ... utime is field 14 overall = index 11 here, stime index 12.
  const utime = Number(f[11]);
  const stime = Number(f[12]);
  if (!Number.isFinite(utime) || !Number.isFinite(stime)) return null;
  return (utime + stime) / CLOCK_TICKS_PER_SEC;
}

/** read_bytes and write_bytes of a `/proc/<pid>/io` body. */
export function parseProcIo(io: string): { read: number; write: number } | null {
  const r = /^read_bytes:\s*(\d+)/m.exec(io);
  const w = /^write_bytes:\s*(\d+)/m.exec(io);
  if (!r || !w) return null;
  return { read: Number(r[1]), write: Number(w[1]) };
}

/** Bytes received and sent over every non-loopback interface of a `/proc/net/dev` body. */
export function parseNetDev(body: string): { rx: number; tx: number } {
  let rx = 0;
  let tx = 0;
  for (const line of body.split("\n")) {
    const m = /^\s*([^:\s]+):\s*(.*)$/.exec(line);
    if (!m || m[1] === "lo") continue;
    const c = m[2]!.trim().split(/\s+/).map(Number);
    if (Number.isFinite(c[0]) && Number.isFinite(c[8])) { rx += c[0]!; tx += c[8]!; }
  }
  return { rx, tx };
}

/** Rates between two raw readings `dtSec` apart. A counter that went down (a pid died) clamps to zero. */
export function usageBetween(prev: RawUsage, cur: RawUsage, dtSec: number): CardUsage {
  if (!(dtSec > 0)) return { cpuPct: null, diskReadKBs: null, diskWriteKBs: null };
  const rate = (a: number | null, b: number | null, scale: number): number | null =>
    a == null || b == null ? null : Math.round((Math.max(0, b - a) / dtSec / scale) * 10) / 10;
  return {
    cpuPct: rate(prev.cpuSeconds, cur.cpuSeconds, 0.01),
    diskReadKBs: rate(prev.diskReadBytes, cur.diskReadBytes, 1024),
    diskWriteKBs: rate(prev.diskWriteBytes, cur.diskWriteBytes, 1024),
  };
}

const read = (path: string): string | null => { try { return readFileSync(path, "utf8"); } catch { return null; } };

/** Raw counters of a pid set (all null off Linux). */
export function readRawUsage(pids: Iterable<number>, platform: string = process.platform): RawUsage {
  if (platform !== "linux") return { cpuSeconds: null, diskReadBytes: null, diskWriteBytes: null };
  let cpu = 0, rd = 0, wr = 0, anyCpu = false, anyIo = false;
  for (const p of pids) {
    const s = read(`/proc/${p}/stat`);
    const c = s == null ? null : parseProcStatCpuSeconds(s);
    if (c != null) { cpu += c; anyCpu = true; }
    const i = read(`/proc/${p}/io`);
    const io = i == null ? null : parseProcIo(i);
    if (io) { rd += io.read; wr += io.write; anyIo = true; }
  }
  return { cpuSeconds: anyCpu ? cpu : null, diskReadBytes: anyIo ? rd : null, diskWriteBytes: anyIo ? wr : null };
}

/** Machine network counters in bytes, or null off Linux. */
export function readNetCounters(platform: string = process.platform): { rx: number; tx: number } | null {
  if (platform !== "linux") return null;
  const body = read("/proc/net/dev");
  return body == null ? null : parseNetDev(body);
}

interface Base { raw: RawUsage; at: number }
const bases = new Map<string, Base>();
const latest = new Map<string, CardUsage>();
let costTotalMs = 0;
let costSamples = 0;
let costLastMs = 0;
let netBase: { rx: number; tx: number; at: number } | null = null;
let netRate: { rxKBs: number; txKBs: number } | null = null;

/** Sample the tree of `rootPid` for `taskId`; the rate needs two samples, the first stores the base. */
export async function sampleCardUsage(taskId: string, rootPid: number, now: number = Date.now()): Promise<CardUsage | null> {
  if (!taskId || !rootPid) return null;
  const t0 = performance.now();
  const pids = await getDescendantPids(rootPid);
  const raw = readRawUsage(pids);
  const net = readNetCounters();
  if (net) {
    if (netBase && now > netBase.at) {
      const dt = (now - netBase.at) / 1000;
      netRate = { rxKBs: Math.round((Math.max(0, net.rx - netBase.rx) / dt / 1024) * 10) / 10, txKBs: Math.round((Math.max(0, net.tx - netBase.tx) / dt / 1024) * 10) / 10 };
    }
    netBase = { ...net, at: now };
  }
  const prev = bases.get(taskId);
  bases.set(taskId, { raw, at: now });
  costLastMs = performance.now() - t0;
  costTotalMs += costLastMs;
  costSamples += 1;
  if (!prev) return null;
  const usage = usageBetween(prev.raw, raw, (now - prev.at) / 1000);
  latest.set(taskId, usage);
  return usage;
}

/** A card's tree is gone: forget its base and reading. */
export function dropCardUsage(taskId: string): void {
  bases.delete(taskId);
  latest.delete(taskId);
}

export function cardUsage(taskId: string): CardUsage | null {
  return latest.get(taskId) ?? null;
}

/** What the sampler itself costs: mean and last sample duration in ms, and how many it took. */
export function samplerCost(): { samples: number; meanMs: number; lastMs: number } {
  return { samples: costSamples, meanMs: costSamples ? Math.round((costTotalMs / costSamples) * 100) / 100 : 0, lastMs: Math.round(costLastMs * 100) / 100 };
}

/** Machine-wide network rate between the last two samples, null until two exist or off Linux. */
export function machineNetRate(): { rxKBs: number; txKBs: number } | null {
  return netRate;
}

/** @internal Test seam. */
export function _resetCardUsage(): void {
  bases.clear(); latest.clear(); costTotalMs = 0; costSamples = 0; costLastMs = 0; netBase = null; netRate = null;
}
