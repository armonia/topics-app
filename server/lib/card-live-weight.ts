/**
 * THE LIVE WEIGHT OF EVERY CARD IN FLIGHT: memory, CPU and disk of its own
 * processes, read from the process table the fleet probe already takes.
 *
 * WHY. The admission gate priced a card with constants (4 GB from the price
 * list, then 0.1 GB at rest and the full price during a heavy check). A card is
 * a set of processes: the native turn host (`turn-host.ts`, spawned by the AI
 * broker with the card's worktree as cwd), a CLI agent, the commands its tools
 * run, its pre-review checks. Each of them is a row of `ps`, and the sum of
 * those rows IS the card's weight. Attilio, 17/12: «non approssimare ma fare
 * tutto dinamicamente tracciando peso».
 *
 * HOW A PROCESS IS PINNED TO A CARD. The scope is the subtree of our own roots
 * (the server and its sidecars, `resolveFleetRoots`): nothing outside it can be
 * a card's. Walking that subtree from the top, a process belongs to the card
 * whose working folder contains its cwd; a process whose cwd matches none
 * inherits its parent's card (a test runner that chdirs into a temp dir is
 * still the card's). The roots themselves are never a card's: the server's
 * cwd may well be a board's folder. `cwdOf` is asked only for processes whose
 * parent has no card yet, so a busy card does not multiply the readings.
 * Two cards sharing one folder (a board that works in place) cannot be told
 * apart by cwd: their processes are split evenly and both readings say
 * `ambiguous`.
 *
 * WHAT IT COSTS, and it is measured, not promised: every `sample` times itself
 * (`cost()`), and the share of one core it took over the span is published
 * next to the readings. The `ps` table is the fleet probe's (one snapshot per
 * 4 s window, already paid); what is added here is one walk of our subtree,
 * one `cwdOf` per unowned process and one disk-I/O read per card process.
 *
 * NETWORK IS NOT MEASURED PER PROCESS, by decision: macOS exposes no per-pid
 * byte counter without spawning `nettop` (a process per reading, heavier than
 * the cards it would weigh), and Linux has none at all outside eBPF. A card's
 * traffic is the model's stream (kilobytes per second) plus the occasional
 * fetch or install; it never decides an admission. The reading says
 * `netBps: null`, NOT MEASURED, never zero.
 */
import type { PsRow } from "./fleet-summary";
import type { DiskIoBytes } from "./proc-disk-io";

/** One card in flight, as the dispatcher knows it. */
export interface LiveCard {
  taskId: string;
  /** The folder its agent works in (worktree or project), or null when unknown: then nothing is pinned to it. */
  cwd: string | null;
}

export interface CardLiveReading {
  taskId: string;
  /** What its processes hold now, in GB (footprint where the kernel says it, rss otherwise). */
  memGB: number;
  /** The highest `memGB` seen since the card entered flight. */
  peakMemGB: number;
  /** CPU over the last window, in percent of the WHOLE machine (0-100), or null on the first reading. */
  cpuPct: number | null;
  /** Disk bytes per second over the last window, or null when unmeasured. */
  diskReadBps: number | null;
  diskWriteBps: number | null;
  /** Always null: see the header, NETWORK IS NOT MEASURED PER PROCESS. */
  netBps: null;
  processCount: number;
  /** When the reading was taken (ms since epoch). */
  at: number;
  /** True when the card shares its folder with another card in flight and the processes were split evenly. */
  ambiguous?: true;
}

export interface LiveWeightTotals {
  cards: number;
  memGB: number;
  cpuPct: number | null;
  diskReadBps: number | null;
  diskWriteBps: number | null;
}

export interface SamplerCost {
  samples: number;
  /** Wall time spent inside `sample`, in ms. */
  busyMs: number;
  /** From the first sample to the last, in ms. */
  spanMs: number;
  /** `busyMs / spanMs` as a percent of ONE core, or null before two samples. */
  percentOfOneCore: number | null;
  /** The slowest single sample, in ms. */
  maxSampleMs: number;
}

export interface CardLiveWeightDeps {
  cwdOf(pid: number): string | null;
  diskIo(pid: number): DiskIoBytes | null;
  cores(): number;
  now?(): number;
  /** A monotonic clock in ms for the self-measurement (default `performance.now`). */
  clock?(): number;
}

const KB_TO_GB = 1024 / 1e9;

/** True when `path` is `dir` or lies inside it (on a path boundary). */
export function pathWithin(path: string, dir: string): boolean {
  if (!dir) return false;
  const d = dir.endsWith("/") && dir.length > 1 ? dir.slice(0, -1) : dir;
  return path === d || path.startsWith(d + "/");
}

interface PidBase { cpuSeconds: number; io: DiskIoBytes | null }

export function createCardLiveWeightMeter(deps: CardLiveWeightDeps) {
  const now = deps.now ?? Date.now;
  const clock = deps.clock ?? (() => performance.now());
  const readings = new Map<string, CardLiveReading>();
  const peaks = new Map<string, number>();
  let prev: { at: number; byPid: Map<number, PidBase> } | null = null;
  const cost = { samples: 0, busyMs: 0, firstAt: 0, lastAt: 0, maxSampleMs: 0 };

  /** The cards (one, or several sharing the folder) whose folder holds `cwd`: the deepest folder wins. */
  function ownersOf(cwd: string | null, cards: readonly LiveCard[]): string[] | null {
    if (!cwd) return null;
    let best: LiveCard[] = [];
    let bestLen = -1;
    for (const c of cards) {
      if (!c.cwd || !pathWithin(cwd, c.cwd)) continue;
      if (c.cwd.length > bestLen) { best = [c]; bestLen = c.cwd.length; }
      else if (c.cwd.length === bestLen) best.push(c);
    }
    return best.length ? best.map((c) => c.taskId) : null;
  }

  function sample(rows: readonly PsRow[], scopeRoots: readonly number[], cards: readonly LiveCard[]): void {
    const t0 = clock();
    const at = now();
    const children = new Map<number, number[]>();
    const byPid = new Map<number, PsRow>();
    for (const r of rows) {
      byPid.set(r.pid, r);
      const list = children.get(r.ppid);
      if (list) list.push(r.pid); else children.set(r.ppid, [r.pid]);
    }
    // Walk our subtree from the roots: a process is the card's whose folder holds
    // its cwd, or its parent's. The roots are shared infrastructure, never a card's.
    const owner = new Map<number, string[]>();
    const rootSet = new Set(scopeRoots);
    const stack: { pid: number; inherited: string[] | null }[] = scopeRoots.map((pid) => ({ pid, inherited: null }));
    const seen = new Set<number>();
    while (stack.length) {
      const { pid, inherited } = stack.pop()!;
      if (seen.has(pid)) continue;
      seen.add(pid);
      let mine: string[] | null = inherited;
      if (!rootSet.has(pid) && byPid.has(pid)) {
        if (!mine) { try { mine = ownersOf(deps.cwdOf(pid), cards); } catch { mine = null; } }
        if (mine) owner.set(pid, mine);
      }
      for (const c of children.get(pid) ?? []) stack.push({ pid: c, inherited: rootSet.has(pid) ? null : mine });
    }

    const dt = prev ? (at - prev.at) / 1000 : 0;
    const cores = Math.max(1, deps.cores());
    const nextBase = new Map<number, PidBase>();
    const acc = new Map<string, { kb: number; cpu: number; read: number; write: number; ioKnown: boolean; n: number; ambiguous: boolean }>();
    for (const c of cards) acc.set(c.taskId, { kb: 0, cpu: 0, read: 0, write: 0, ioKnown: false, n: 0, ambiguous: false });
    for (const [pid, ids] of owner) {
      const row = byPid.get(pid)!;
      let io: DiskIoBytes | null = null;
      try { io = deps.diskIo(pid); } catch { io = null; }
      nextBase.set(pid, { cpuSeconds: row.cpuSeconds, io });
      const base = prev?.byPid.get(pid);
      // A pid born inside the window spent all of its counters inside it.
      const dCpu = Math.max(0, row.cpuSeconds - (base?.cpuSeconds ?? 0));
      const dRead = io ? Math.max(0, io.readBytes - (base?.io?.readBytes ?? 0)) : 0;
      const dWrite = io ? Math.max(0, io.writeBytes - (base?.io?.writeBytes ?? 0)) : 0;
      const share = 1 / ids.length;
      for (const id of ids) {
        const a = acc.get(id);
        if (!a) continue;
        a.kb += (row.footprintKB ?? row.rssKB) * share;
        a.cpu += dCpu * share;
        a.read += dRead * share;
        a.write += dWrite * share;
        if (io) a.ioKnown = true;
        a.n += 1;
        if (ids.length > 1) a.ambiguous = true;
      }
    }

    const live = new Set(cards.map((c) => c.taskId));
    for (const id of [...readings.keys()]) if (!live.has(id)) { readings.delete(id); peaks.delete(id); }
    for (const [id, a] of acc) {
      const memGB = a.kb * KB_TO_GB;
      const peak = Math.max(peaks.get(id) ?? 0, memGB);
      peaks.set(id, peak);
      const measuredWindow = prev != null && dt > 0;
      readings.set(id, {
        taskId: id,
        memGB,
        peakMemGB: peak,
        cpuPct: measuredWindow ? (a.cpu / dt / cores) * 100 : null,
        diskReadBps: measuredWindow && a.ioKnown ? a.read / dt : null,
        diskWriteBps: measuredWindow && a.ioKnown ? a.write / dt : null,
        netBps: null,
        processCount: a.n,
        at,
        ...(a.ambiguous ? { ambiguous: true as const } : {}),
      });
    }
    prev = { at, byPid: nextBase };

    const spent = clock() - t0;
    cost.samples += 1;
    cost.busyMs += spent;
    cost.maxSampleMs = Math.max(cost.maxSampleMs, spent);
    if (cost.samples === 1) cost.firstAt = t0;
    cost.lastAt = t0 + spent;
  }

  return {
    sample,
    /** The card's last reading, or null when it is not in flight or was never sampled. */
    reading(taskId: string): CardLiveReading | null {
      return readings.get(taskId) ?? null;
    },
    readings(): CardLiveReading[] {
      return [...readings.values()];
    },
    /** The sum over every card in flight. A figure no card measured stays null. */
    totals(): LiveWeightTotals {
      const list = [...readings.values()];
      const sumOrNull = (pick: (r: CardLiveReading) => number | null): number | null => {
        const known = list.map(pick).filter((v): v is number => v != null);
        return known.length ? known.reduce((s, v) => s + v, 0) : null;
      };
      return {
        cards: list.length,
        memGB: list.reduce((s, r) => s + r.memGB, 0),
        cpuPct: sumOrNull((r) => r.cpuPct),
        diskReadBps: sumOrNull((r) => r.diskReadBps),
        diskWriteBps: sumOrNull((r) => r.diskWriteBps),
      };
    },
    /** The turn ended: its reading and peak go. */
    forget(taskId: string): void {
      readings.delete(taskId);
      peaks.delete(taskId);
    },
    cost(): SamplerCost {
      const spanMs = cost.samples > 1 ? cost.lastAt - cost.firstAt : 0;
      return {
        samples: cost.samples,
        busyMs: cost.busyMs,
        spanMs,
        percentOfOneCore: spanMs > 0 ? (cost.busyMs / spanMs) * 100 : null,
        maxSampleMs: cost.maxSampleMs,
      };
    },
  };
}

export type CardLiveWeightMeter = ReturnType<typeof createCardLiveWeightMeter>;
