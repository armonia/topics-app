/**
 * A SIMULATOR BOOTED BY AN AGENT, FOLLOWED FROM THE PROCESS TABLE.
 *
 * `simctl boot` returns at once and the simulator keeps booting for minutes with
 * hundreds of processes. They are children of `launchd_sim`, whose parent is
 * launchd: neither the command's tree nor its process group reaches them, and
 * the machine stops answering. So the broker of the heavy line starts a watch
 * when a boot gets its place. The watch waits for the `launchd_sim` of the
 * device the command names, moves it and everything below it to background
 * priority, and keeps the place taken until the boot has settled.
 *
 * A simulator older than the watch, or of a device the command does not name,
 * is never touched: the person's own simulators stay as they are.
 */
import { execFile, spawn } from "node:child_process";
import { simulatorBootTarget } from "../lib/heavy-command";
import type { SimulatorHold } from "./heavy-slot";

export interface SimulatorRow {
  pid: number;
  ppid: number;
  cpuPct: number;
  /** Seconds since the process started. */
  ageSec: number;
  command: string;
}

export interface SimulatorBootDeps {
  now: () => number;
  /** The process table, or null when it could not be read. */
  rows: () => Promise<SimulatorRow[] | null>;
  /** The device ids that carry this name. */
  udidsNamed: (name: string) => Promise<string[]>;
  background: (pid: number) => void;
  /** Runs `fn` repeatedly and returns the way to stop it. */
  every: (fn: () => void, ms: number) => () => void;
}

const TICK_MS = 1_000;
/** A booted simulator is swept at this pace, for the processes it starts later. */
const SETTLED_EVERY_TICKS = 10;
/** Below this CPU (percent of one core, whole tree) for two looks, the boot is over. */
const SETTLED_CPU_PCT = 100;
const MAX_BOOT_MS = 5 * 60_000;
/** A boot command that ended without a simulator showing up failed. */
const NO_SHOW_AFTER_END_MS = 10_000;
const NO_SHOW_MS = 3 * 60_000;

const LAUNCHD_SIM = /launchd_sim\b.*\/CoreSimulator\/Devices\/([0-9A-Fa-f-]{36})\//;
const UDID = /^[0-9A-Fa-f-]{36}$/;

interface Watch {
  target: string;
  startedAt: number;
  endedAt: number | null;
  /** The command runs without a place: it may never run at all. */
  placeless: boolean;
  udids: Set<string> | null;
  sim: { pid: number; claimedAt: number } | null;
  lowered: Set<number>;
  calm: number;
  settled: boolean;
}

export function createSimulatorBootWatch(deps: SimulatorBootDeps): SimulatorHold & { tick: () => Promise<void> } {
  const watches = new Map<string, Watch>();
  let stop: (() => void) | null = null;
  let running = false;
  let ticks = 0;

  function over(w: Watch): boolean {
    if (w.sim) return false;
    const t = deps.now();
    return t - w.startedAt > NO_SHOW_MS || (w.endedAt !== null && t - w.endedAt > NO_SHOW_AFTER_END_MS);
  }

  function claim(w: Watch, rows: readonly SimulatorRow[]): void {
    const taken = new Set([...watches.values()].flatMap((o) => (o.sim ? [o.sim.pid] : [])));
    const sinceStart = (deps.now() - w.startedAt) / 1000;
    for (const r of rows) {
      const udid = LAUNCHD_SIM.exec(r.command)?.[1]?.toUpperCase();
      // `ps` rounds ages down to the second.
      if (!udid || taken.has(r.pid) || r.ageSec > sinceStart + 1) continue;
      if (w.target !== "*" && !w.udids?.has(udid)) continue;
      w.sim = { pid: r.pid, claimedAt: deps.now() };
      return;
    }
  }

  function lower(w: Watch, rows: readonly SimulatorRow[]): void {
    const root = w.sim!.pid;
    const tree = new Set([root]);
    for (let grew = true; grew;) {
      grew = false;
      for (const r of rows) if (tree.has(r.ppid) && !tree.has(r.pid)) { tree.add(r.pid); grew = true; }
    }
    let cpu = 0;
    for (const r of rows) {
      if (!tree.has(r.pid)) continue;
      cpu += r.cpuPct;
      if (w.lowered.has(r.pid)) continue;
      w.lowered.add(r.pid);
      deps.background(r.pid);
    }
    w.calm = cpu < SETTLED_CPU_PCT ? w.calm + 1 : 0;
    if (w.calm >= 2 || deps.now() - w.sim!.claimedAt > MAX_BOOT_MS) w.settled = true;
  }

  async function tick(): Promise<void> {
    if (running) return;
    running = true;
    try {
      ticks++;
      const due = ticks % SETTLED_EVERY_TICKS === 0 || [...watches.values()].some((w) => !w.settled);
      const rows = due ? await deps.rows() : null;
      for (const [id, w] of watches) {
        if (rows && w.sim && !rows.some((r) => r.pid === w.sim!.pid && LAUNCHD_SIM.test(r.command))) { watches.delete(id); continue; }
        if (rows && !w.sim) {
          if (w.target !== "*" && !w.udids?.size) {
            const found = UDID.test(w.target) ? [w.target] : await deps.udidsNamed(w.target).catch(() => []);
            w.udids = new Set(found.map((u) => u.toUpperCase()));
          }
          // A target that cannot be read is only claimed while its own command holds the place.
          if (w.target !== "*" || (!w.placeless && w.endedAt === null)) claim(w, rows);
        }
        if (rows && w.sim) lower(w, rows);
        if (over(w)) watches.delete(id);
      }
    } finally {
      running = false;
      if (watches.size === 0) { stop?.(); stop = null; }
    }
  }

  return {
    tick,
    isBoot: (label) => simulatorBootTarget(label) !== null,
    start(id, label, placeless = false) {
      const target = simulatorBootTarget(label);
      if (target === null) return;
      watches.set(id, { target, startedAt: deps.now(), endedAt: null, placeless, udids: null, sim: null, lowered: new Set(), calm: 0, settled: false });
      stop ??= deps.every(() => { void tick(); }, TICK_MS);
    },
    ended(id) {
      const w = watches.get(id);
      if (w) w.endedAt ??= deps.now();
    },
    booting(id) {
      const w = watches.get(id);
      return !!w && !w.settled && !over(w);
    },
  };
}

/** `ps` prints an age as `[[dd-]hh:]mm:ss`. */
export function parseEtime(text: string): number {
  const [clock, days] = text.split("-").reverse();
  const seconds = clock!.split(":").reduce((n, part) => n * 60 + Number(part), 0);
  return seconds + Number(days ?? 0) * 86_400;
}

export function parseSimulatorRows(out: string): SimulatorRow[] {
  const rows: SimulatorRow[] = [];
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+([\d.,]+)\s+([\d:-]+)\s+(.*)$/.exec(line);
    if (m) rows.push({ pid: +m[1]!, ppid: +m[2]!, cpuPct: Number(m[3]!.replace(",", ".")), ageSec: parseEtime(m[4]!), command: m[5]! });
  }
  return rows;
}

function read(command: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: 20_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => resolve(error ? null : String(stdout)));
  });
}

/** The watch on this Mac. Elsewhere there is no simulator to follow. */
export function machineSimulatorWatch(): SimulatorHold | undefined {
  if (process.platform !== "darwin") return undefined;
  return createSimulatorBootWatch({
    now: () => Date.now(),
    rows: async () => {
      const out = await read("/bin/ps", ["-axww", "-o", "pid=,ppid=,%cpu=,etime=,command="]);
      return out === null ? null : parseSimulatorRows(out);
    },
    udidsNamed: async (name) => {
      const out = await read("/usr/bin/xcrun", ["simctl", "list", "devices", "-j"]);
      if (out === null) return [];
      const listed = JSON.parse(out) as { devices?: Record<string, { name?: string; udid?: string }[]> };
      return Object.values(listed.devices ?? {}).flat().flatMap((d) => (d.name === name && d.udid ? [d.udid] : []));
    },
    background: (pid) => {
      spawn("/usr/sbin/taskpolicy", ["-b", "-p", String(pid)], { stdio: "ignore" }).on("error", () => {});
    },
    every: (fn, ms) => {
      const timer = setInterval(fn, ms);
      timer.unref?.();
      return () => clearInterval(timer);
    },
  });
}
