/**
 * THE MACHINE-WIDE SLOT FOR HEAVY COMMANDS, served by Topics.
 *
 * Every harness on the machine (Topics agents, the Claude desktop app, Codex,
 * other CLIs) asks here before a heavy command (tsc, a targeted `bun test`,
 * cargo, vitest, ffmpeg) and releases when it ends. The decision is taken on
 * what the machine can bear, memory first and CPU second, never on how many
 * agents exist: the sessions themselves cost almost nothing, their gates do.
 *
 * WHY IT IS NOT `scripts/slot.ts`. That one counts files in a directory and
 * admits `cores/4` runs whatever the memory says, so a Mac with 31 of 32 GB used
 * still admitted a typecheck that then ran 30 minutes in swap. Here a request is
 * admitted when a slot is free AND the pressure reader says there is room.
 *
 * PROGRESS IS GUARANTEED, NOT IMMEDIATE. With nothing held, the first request
 * still waits when memory is critically low, or CPU or load is already past its
 * ceiling (an external load, not just our own holders, can push them there),
 * and the client gives up waiting after a deadline (fail-open, see
 * `scripts/heavy-slot.ts`): a queue that can block work forever is worse than
 * no queue, but one that always lets the first one through at any load is no
 * ceiling at all.
 *
 * A HOLDER NEVER LEAKS. A lease with a pid is dropped when that process is dead
 * (renewal is not needed: a shell hook cannot renew), one without a pid when it
 * stopped renewing; both at the wall-clock cap. A waiter that stopped polling is
 * dropped from the line, so a killed harness cannot hold the queue.
 */

export interface HeavyPressure {
  /** Gigabytes really available, or null when not measured (never blocks). */
  availableMemGB: number | null;
  /** Machine-wide busy percentage, or null when not measured (never blocks). */
  cpuPct: number | null;
  /** 1-minute load divided by the cores, or null when not measured (never blocks). */
  loadPerCore?: number | null;
}

export interface HeavySlotConfig {
  /** Hard ceiling on concurrent holders. */
  maxSlots: number;
  /** A second holder (and more) needs at least this much memory available. */
  memFloorGB: number;
  /** Measured peak RAM of one heavy command (tests, build, preview). */
  checkCostGB: number;
  /** A fresh holder's RAM is not yet in `availableMemGB` for this long: its cost is counted on top. */
  warmupMs: number;
  /** Even the first holder waits below this (the machine is swapping). */
  criticalMemGB: number;
  /** Nobody is admitted above this machine-wide CPU percentage. */
  cpuCeilingPct: number;
  /** Nobody is admitted above this 1-minute load per core. */
  loadCeilingPerCore: number;
  /** A lease WITHOUT a pid not renewed for this long is gone (one with a pid lives while the pid does). */
  leaseTtlMs: number;
  /** A lease older than this is gone whatever it says. */
  maxRunMs: number;
  /** A waiter not polled for this long is gone. */
  waiterTtlMs: number;
}

/** A third of the cores: each heavy command (tsc, bun test, cargo) runs on several of them. */
export function heavySlotsFor(cores: number): number {
  return Math.max(2, Math.floor((Math.floor(cores) || 1) / 3));
}

export const HEAVY_SLOT_DEFAULTS: HeavySlotConfig = {
  // Replaced by `heavySlotsFor(cores)` where the machine is known.
  maxSlots: 4,
  memFloorGB: 6,
  criticalMemGB: 1.5,
  checkCostGB: 4,
  warmupMs: 90_000,
  cpuCeilingPct: 85,
  // Load is not a percentage: it counts every runnable process, so the agents alone keep it at 1.3-1.7 per core
  // with a third of the CPU free (measured 26/12, 16-20 on 12 cores). At 0.85 nobody got in and every command
  // waited out its deadline. Same value as `LOAD_CEILING_PER_CORE` of the review checks.
  loadCeilingPerCore: 2,
  leaseTtlMs: 90_000,
  maxRunMs: 60 * 60_000,
  waiterTtlMs: 45_000,
};

/**
 * A simulator boot outlives its command (`services/simulator-boot.ts`): one
 * boots at a time, and its place stays taken until the watch says it settled.
 */
export interface SimulatorHold {
  isBoot: (label: string) => boolean;
  /** `placeless`: the command runs without a place, after waiting too long or being stopped. */
  start: (id: string, label: string, placeless?: boolean) => void;
  /** The command that asked is over. */
  ended: (id: string) => void;
  booting: (id: string) => boolean;
}

export interface HeavySlotDeps {
  now: () => number;
  pressure: () => HeavyPressure;
  alive: (pid: number) => boolean;
  simulators?: SimulatorHold;
}

/** `ending`: the command is over and the simulator it booted still holds the place. */
interface Lease { id: string; label: string; pid: number | null; since: number; renewed: number; ending?: true }
interface Waiter { id: string; label: string; pid: number | null; since: number; polled: number; reason?: string }

export type HeavySlotAnswer =
  | { state: "granted"; id: string; waitedMs: number; reason?: string }
  | { state: "waiting"; id: string; position: number; reason: string };

export function admits(held: number, p: HeavyPressure, cfg: HeavySlotConfig, warming = 0): { ok: boolean; reason: string } {
  if (held >= cfg.maxSlots) return { ok: false, reason: `${held} heavy commands already running` };
  if (p.availableMemGB != null && p.availableMemGB < cfg.criticalMemGB) {
    return { ok: false, reason: `memory critical (${p.availableMemGB.toFixed(1)} GB available)` };
  }
  // The ceiling holds even with nothing held: an external load (not one of
  // our own leases) can already have the machine over it.
  if (p.cpuPct != null && p.cpuPct > cfg.cpuCeilingPct) {
    return { ok: false, reason: `cpu busy (${Math.round(p.cpuPct)}%)` };
  }
  // A queue of processes does not show in the CPU percentage, which stops at 100: the load does.
  if (p.loadPerCore != null && p.loadPerCore > cfg.loadCeilingPerCore) {
    return { ok: false, reason: `load high (${p.loadPerCore.toFixed(1)} per core)` };
  }
  if (held === 0) return { ok: true, reason: "idle" };
  if (p.availableMemGB != null && p.availableMemGB < cfg.memFloorGB) {
    return { ok: false, reason: `memory low (${p.availableMemGB.toFixed(1)} GB available)` };
  }
  // Priced by the measured cost: the RAM left after the holders still ramping up and this one must stay above critical.
  if (p.availableMemGB != null && p.availableMemGB - cfg.checkCostGB * (warming + 1) < cfg.criticalMemGB) {
    return { ok: false, reason: `memory for ${held} checks already taken (${p.availableMemGB.toFixed(1)} GB available)` };
  }
  return { ok: true, reason: "room" };
}

export interface HeavySlotBroker {
  /** Ask for a place. Call again with the returned id to keep waiting. */
  request(input: { label: string; pid?: number | null; id?: string }): HeavySlotAnswer;
  /** Keep a lease alive. False when it is unknown (already reaped). */
  renew(id: string): boolean;
  /** Free a lease or leave the line. Idempotent. */
  release(id: string): boolean;
  status(): { held: Lease[]; waiting: Waiter[]; config: HeavySlotConfig };
}

export function createHeavySlotBroker(deps: HeavySlotDeps, overrides: Partial<HeavySlotConfig> = {}): HeavySlotBroker {
  const cfg: HeavySlotConfig = { ...HEAVY_SLOT_DEFAULTS, ...overrides };
  const held = new Map<string, Lease>();
  const line: Waiter[] = [];
  // Waiters admitted by someone else's drain, read once by their next poll.
  const granted = new Map<string, { waitedMs: number; reason?: string }>();
  let seq = 0;

  function warming(): number {
    const t = deps.now();
    let n = 0;
    for (const l of held.values()) if (t - l.since < cfg.warmupMs) n++;
    return n;
  }

  const sim = deps.simulators;
  /** A simulator boot behind another one: it waits, and lets the rest of the line pass. */
  const behindSimulator = (label: string) => !!sim && sim.isBoot(label) && [...held.values()].some((l) => sim.isBoot(l.label));

  /** Hands the place over to the simulator still booting. False when there is none. */
  function leftToSimulator(l: Lease): boolean {
    if (!sim?.isBoot(l.label)) return false;
    sim.ended(l.id);
    if (!sim.booting(l.id)) return false;
    l.pid = null;
    l.ending = true;
    return true;
  }

  function reap(): void {
    const t = deps.now();
    for (const [id, l] of held) {
      const dead = l.pid != null && !deps.alive(l.pid);
      // A lease with a pid lives as long as the pid does: a shell hook cannot renew.
      const lapsed = l.pid == null && t - l.renewed > cfg.leaseTtlMs;
      const gone = l.ending ? !sim!.booting(id) : (dead || lapsed) && !leftToSimulator(l);
      if (gone || t - l.since > cfg.maxRunMs) held.delete(id);
    }
    for (let i = line.length - 1; i >= 0; i--) {
      const w = line[i]!;
      const dead = w.pid != null && !deps.alive(w.pid);
      if (dead || t - w.polled > cfg.waiterTtlMs) line.splice(i, 1);
    }
  }

  /** Admit from the head of the line while the verdict says yes (FIFO). */
  function drain(): void {
    for (;;) {
      const next = line.findIndex((x) => !behindSimulator(x.label));
      if (next < 0 || !admits(held.size, deps.pressure(), cfg, warming()).ok) return;
      const w = line.splice(next, 1)[0]!;
      const t = deps.now();
      held.set(w.id, { id: w.id, label: w.label, pid: w.pid, since: t, renewed: t });
      sim?.start(w.id, w.label);
      granted.set(w.id, { waitedMs: t - w.since, ...(w.reason && { reason: w.reason }) });
    }
  }

  return {
    request({ label, pid = null, id }) {
      reap();
      const t = deps.now();
      if (id && granted.has(id)) {
        const admitted = granted.get(id)!;
        granted.delete(id);
        const l = held.get(id);
        if (l) l.renewed = t;
        return { state: "granted", id, ...admitted };
      }
      if (id && held.has(id)) {
        held.get(id)!.renewed = t;
        return { state: "granted", id, waitedMs: 0 };
      }
      let w = id ? line.find((x) => x.id === id) : undefined;
      if (!w) {
        w = { id: id ?? `h${t.toString(36)}${(seq++).toString(36)}`, label, pid, since: t, polled: t };
        line.push(w);
      }
      w.polled = t;
      drain();
      if (granted.has(w.id)) {
        const admitted = granted.get(w.id)!;
        granted.delete(w.id);
        return { state: "granted", id: w.id, ...admitted };
      }
      const position = line.indexOf(w) + 1;
      const head = admits(held.size, deps.pressure(), cfg, warming());
      const ahead = `${position - 1} ahead in line`;
      // Behind others, what holds the head is the real cause of the wait.
      w.reason = behindSimulator(w.label) ? "another simulator is booting" : position === 1 ? head.reason : head.ok ? ahead : `${ahead} (${head.reason})`;
      return { state: "waiting", id: w.id, position, reason: w.reason };
    },
    renew(id) {
      const l = held.get(id);
      if (!l) return false;
      l.renewed = deps.now();
      return true;
    },
    release(id) {
      granted.delete(id);
      const i = line.findIndex((x) => x.id === id);
      // Leaving the line without a place: the command may run all the same.
      if (i >= 0) {
        const [left] = line.splice(i, 1);
        sim?.start(id, left!.label, true);
      }
      const l = held.get(id);
      const had = !!l && (leftToSimulator(l) || held.delete(id));
      reap();
      drain();
      return had || i >= 0;
    },
    status() {
      reap();
      return { held: [...held.values()], waiting: [...line], config: cfg };
    },
  };
}
