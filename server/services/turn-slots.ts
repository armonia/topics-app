/**
 * THE MACHINE-WIDE CEILING ON TURNS WORKING TOGETHER.
 *
 * One count for chats and cards. A person's message never asks here; a turn that
 * starts on its own (boot resume, wake, scheduled job, sub-agent, card turn)
 * waits in one FIFO line while the Mac is above the ceiling. Measured on 24/12:
 * 53 chats and cards at once on 12 cores, load 90, because only new cards had a
 * brake.
 *
 * Above the ceiling means any of: as many open turns as cores, a one-minute load
 * of `loadPerCoreMax` per core, or a full group already started in the last
 * `groupWindowMs` (load lags behind the turns that cause it, so starts are paced:
 * after a restart chats come back in groups, not all together).
 *
 * PROGRESS IS GUARANTEED: with nothing running the head of the line always
 * starts, and a turn that waited `maxWaitMs` starts anyway (paced by the group),
 * so a turn waiting on another one can never deadlock the line.
 *
 * Unwired (tests, tools) it admits everything.
 */
import { machineCores } from "../lib/machine-cores";

export type QueueReason = "ceiling" | "load" | "group";
export interface QueuedTurn { sessionKey: string; reason: QueueReason; since: number }

export interface TurnSlotsConfig {
  /** Open turns on the machine above which automatic turns wait. */
  ceiling: number;
  loadPerCoreMax: number;
  /** Automatic turns started together at most, per window. */
  groupSize: number;
  groupWindowMs: number;
  maxWaitMs: number;
  /** An admitted turn counts as running this long while its stream is not open yet. */
  reservationMs: number;
  pollMs: number;
}

export function turnSlotsConfig(cores: number, env: Record<string, string | undefined> = process.env): TurnSlotsConfig {
  const n = Number(env.TOPICS_TURN_CEILING);
  return {
    ceiling: Number.isInteger(n) && n > 0 ? n : Math.max(2, cores),
    loadPerCoreMax: 1.5,
    groupSize: Math.max(2, Math.round(cores / 3)),
    groupWindowMs: 20_000,
    maxWaitMs: 30 * 60_000,
    reservationMs: 60_000,
    pollMs: 1_000,
  };
}

export interface TurnSlotsDeps {
  /** Sessions with a turn open right now: chats and cards alike. */
  openSessions: () => Iterable<string>;
  /** One-minute load average divided by the cores; null when not measured. */
  loadPerCore: () => number | null;
  now?: () => number;
  onChange?: (queued: QueuedTurn[]) => void;
  log?: (message: string) => void;
}

export interface TurnAdmission { waitedMs: number; cancelled?: true }

export interface TurnSlots {
  /** Resolves when the automatic turn of this session may start. */
  admit(sessionKey: string, source: string): Promise<TurnAdmission>;
  wouldWait(sessionKey: string): boolean;
  /** Takes a session out of the line (its turn was stopped before it started). */
  cancel(sessionKey: string): void;
  queued(): QueuedTurn[];
  running(): number;
  /** One pass over the line; the timer calls it, tests call it by hand. */
  pump(): void;
}

interface Waiter extends QueuedTurn { source: string; done: Promise<TurnAdmission>; resolve: (a: TurnAdmission) => void }

export function createTurnSlots(deps: TurnSlotsDeps, config: TurnSlotsConfig): TurnSlots {
  const now = deps.now ?? Date.now;
  const line: Waiter[] = [];
  const reserved = new Map<string, number>();
  let starts: number[] = [];
  let timer: ReturnType<typeof setInterval> | null = null;

  function active(): Set<string> {
    const open = new Set(deps.openSessions());
    for (const [sk, at] of reserved) {
      // Once the stream is open the ledger counts it; the reservation is spent.
      if (open.has(sk) || now() - at > config.reservationMs) reserved.delete(sk);
    }
    for (const sk of reserved.keys()) open.add(sk);
    return open;
  }

  /** Why an automatic turn may not start now, or null when it may. */
  function refusal(running: number, waitedMs: number): QueueReason | null {
    starts = starts.filter((t) => now() - t < config.groupWindowMs);
    if (running === 0) return null;
    if (starts.length >= config.groupSize) return "group";
    if (waitedMs >= config.maxWaitMs) return null;
    if (running >= config.ceiling) return "ceiling";
    const load = deps.loadPerCore();
    return load != null && load >= config.loadPerCoreMax ? "load" : null;
  }

  function start(sessionKey: string): void {
    reserved.set(sessionKey, now());
    starts.push(now());
  }

  function changed(): void {
    if (line.length === 0 && timer) { clearInterval(timer); timer = null; }
    deps.onChange?.(queued());
  }

  function queued(): QueuedTurn[] {
    return line.map(({ sessionKey, reason, since }) => ({ sessionKey, reason, since }));
  }

  function pump(): void {
    let moved = false;
    while (line.length > 0) {
      const head = line[0]!;
      const running = active();
      const already = running.has(head.sessionKey);
      const why = already ? null : refusal(running.size, now() - head.since);
      if (why) {
        if (head.reason !== why) { for (const w of line) w.reason = why; moved = true; }
        break;
      }
      line.shift();
      if (!already) start(head.sessionKey);
      const waitedMs = now() - head.since;
      deps.log?.(`${head.sessionKey}: ${head.source} starts after ${Math.round(waitedMs / 1000)} s in line`);
      head.resolve({ waitedMs });
      moved = true;
    }
    if (moved) changed();
  }

  return {
    admit(sessionKey, source) {
      const running = active();
      // A session already counted adds no turn to the machine.
      if (running.has(sessionKey)) return Promise.resolve({ waitedMs: 0 });
      const waiting = line.find((w) => w.sessionKey === sessionKey);
      if (waiting) return waiting.done;
      const why = line.length > 0 ? line[0]!.reason : refusal(running.size, 0);
      if (!why) { start(sessionKey); return Promise.resolve({ waitedMs: 0 }); }
      let resolve!: (a: TurnAdmission) => void;
      const done = new Promise<TurnAdmission>((r) => { resolve = r; });
      line.push({ sessionKey, source, reason: why, since: now(), done, resolve });
      deps.log?.(`${sessionKey}: ${source} waits (${why}), ${running.size} turns running, ${line.length} in line`);
      if (!timer) { timer = setInterval(pump, config.pollMs); timer.unref?.(); }
      changed();
      return done;
    },
    wouldWait(sessionKey) {
      const running = active();
      if (running.has(sessionKey)) return false;
      return line.length > 0 || refusal(running.size, 0) !== null;
    },
    cancel(sessionKey) {
      const i = line.findIndex((w) => w.sessionKey === sessionKey);
      if (i < 0) return;
      const [w] = line.splice(i, 1);
      w!.resolve({ waitedMs: now() - w!.since, cancelled: true });
      changed();
    },
    queued,
    running: () => active().size,
    pump,
  };
}

const OPEN_DOOR: TurnSlots = {
  admit: () => Promise.resolve({ waitedMs: 0 }),
  wouldWait: () => false,
  cancel: () => {},
  queued: () => [],
  running: () => 0,
  pump: () => {},
};

let shared: TurnSlots = OPEN_DOOR;
export const turnSlots = (): TurnSlots => shared;
/** Installs the machine's line (server boot); `null` puts the open door back. */
export function setTurnSlots(slots: TurnSlots | null): void { shared = slots ?? OPEN_DOOR; }

/** The frame the open windows draw the waiting line from: the whole list, every time. */
export const turnQueueFrame = (queued: QueuedTurn[] = shared.queued()) => ({ type: "turn:queue" as const, queued });

export function defaultTurnSlotsConfig(): TurnSlotsConfig {
  return turnSlotsConfig(machineCores());
}
