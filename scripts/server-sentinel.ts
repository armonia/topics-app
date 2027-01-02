/**
 * The thresholds that give up on a running server program
 * (openspec/changes/server-on-rust/switch-on.md, "Cosa fa tornare indietro"). allow-italian: the section's title
 *
 * This file only measures and decides; `server-engine.ts` acts. It runs in a
 * process of its own, so a server that hangs cannot stop it.
 *
 * A server that answers is never given up on for what it costs: memory and CPU
 * above their numbers are said to the person and nothing more. Restarting it did
 * not bring them down, and each restart cut the work in flight.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DaemonState } from "./server-engine";

export interface Limits {
  /** Between two health probes. */
  everyMs: number;
  /** Probes in a row that are not healthy. */
  strikes: number;
  /** A server that has not answered once yet is left to the boot check this long. */
  bootMs: number;
  /** Distinct routes the server said it has not ported, within `routesMs` of the switch. */
  routes: number;
  routesMs: number;
  /** Memory and CPU are judged over this much time. */
  windowMs: number;
  memoryBytes: number;
  cpuShare: number;
  integrityEveryMs: number;
  /** Unasked exits within `exitsMs`. */
  exits: number;
  exitsMs: number;
}

/**
 * The numbers of the table; the environment overrides them.
 *
 * Memory and CPU come from the real server at work, 27 and 28/12, all chats
 * open: between 45% and 90% of a core and 0.6 to 0.85 GB. The first values,
 * 956 MB and 37%, were below the ordinary use of the server.
 */
export function limits(env: Record<string, string | undefined> = process.env): Limits {
  const n = (name: string, fallback: number) => Number(env[name] || fallback);
  return {
    everyMs: n("TOPICS_SENTINEL_EVERY_S", 10) * 1000,
    strikes: 3,
    bootMs: n("TOPICS_ENGINE_BOOT_S", 120) * 1000,
    routes: 3,
    routesMs: 3_600_000,
    windowMs: n("TOPICS_SENTINEL_WINDOW_S", 1800) * 1000,
    memoryBytes: n("TOPICS_SENTINEL_MEMORY_MB", 1400) * 1024 * 1024,
    cpuShare: n("TOPICS_SENTINEL_CPU_PCT", 100) / 100,
    integrityEveryMs: n("TOPICS_SENTINEL_INTEGRITY_S", 3600) * 1000,
    exits: 2,
    exitsMs: 3_600_000,
  };
}

/** What the server itself appends to (`native/server-app`, `say_not_ported`). */
export const notPortedPath = (home: string) => join(home, "server-engine-not-ported.log");
const exitsPath = (home: string) => join(home, "server-engine-exits");

/** A new program starts from nothing. */
export function forgetSignals(home: string): void {
  rmSync(notPortedPath(home), { force: true });
  rmSync(exitsPath(home), { force: true });
}

const lines = (path: string): string[] => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : []);

/** Distinct routes said not ported between the start of the program and `withinMs` later. */
export function notPortedRoutes(home: string, since: number, withinMs: number): string[] {
  const found = new Set<string>();
  for (const line of lines(notPortedPath(home))) {
    const space = line.indexOf(" ");
    const at = Number(line.slice(0, space));
    if (at >= since && at <= since + withinMs) found.add(line.slice(space + 1));
  }
  return [...found];
}

/** What the Rust server ends with when a restart was asked of it (`server-rs/src/boot.rs`, the same number). */
const RESTART_ASKED = 76;

/**
 * The supervisor saw the server end with `code`. A stop somebody asks for ends with
 * 0 and a restart with `RESTART_ASKED`; anything else is counted. Says the reason
 * when there are too many.
 */
export function unaskedExit(home: string, code: number, now: number, l: Limits): string | null {
  if (code === 0 || code === RESTART_ASKED) return null;
  const recent = lines(exitsPath(home)).map(Number).filter((at) => now - at < l.exitsMs);
  recent.push(now);
  writeFileSync(exitsPath(home), `${recent.join("\n")}\n`);
  return recent.length >= l.exits ? `the process ended ${recent.length} times in an hour without being asked (code ${code})` : null;
}

export interface Usage {
  /** Resident memory, bytes. */
  rss: number;
  /** CPU time spent since the process started. */
  cpuMs: number;
}

/** A line of `ps -o rss=,time=`: `[[dd-]hh:]mm:ss[.cc]` on macOS and Linux. */
export function readPs(line: string): Usage | null {
  const [rss, time] = line.trim().split(/\s+/);
  const match = time?.match(/^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+(?:\.\d+)?)$/);
  if (!rss || !match) return null;
  const [, days = "0", hours = "0", minutes, seconds] = match;
  const total = ((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds);
  return { rss: Number(rss) * 1024, cpuMs: Math.round(total * 1000) };
}

export interface Signal {
  reason: string;
  /**
   * The server is still fit to wait for its turns before it stops. False when it
   * does not answer, or when every further write could make the damage worse.
   */
  drain: boolean;
}

export interface SentinelDeps {
  alive(): boolean;
  state(): DaemonState | null;
  /** `null` when `healthz?query=1` answers 200. */
  unhealthy(state: DaemonState): Promise<string | null>;
  usage(): Usage | null;
  /** Memory or CPU passed its number: said to the person, the server stays. */
  warn(reason: string): void;
  notPorted(): string[];
  /** The findings of `PRAGMA integrity_check`; empty when whole or not readable right now. */
  integrity(): Promise<string[]>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

interface Sample extends Usage { at: number }

/** Over the whole window: every sample above the memory, or the mean above the CPU. */
export function overload(samples: Sample[], l: Limits): string | null {
  const first = samples[0];
  const last = samples.at(-1);
  if (!first || !last || last.at - first.at < l.windowMs) return null;
  const minutes = Math.round((last.at - first.at) / 60_000);
  const mib = (bytes: number) => Math.round(bytes / 1024 / 1024);
  if (samples.every((s) => s.rss > l.memoryBytes)) {
    return `memory above ${mib(l.memoryBytes)} MB for ${minutes} minutes (now ${mib(last.rss)} MB)`;
  }
  const share = (last.cpuMs - first.cpuMs) / (last.at - first.at);
  return share > l.cpuShare ? `CPU at ${Math.round(share * 100)}% of a core for ${minutes} minutes` : null;
}

/**
 * Watches one server until a threshold is passed. `null` when there is
 * nothing left to watch: the process ended. Memory and CPU are only warnings,
 * one for each stretch above the number.
 *
 * `foundHealthy`: the boot check already saw the server answer. Without it a
 * server that hangs before the first probe here gets the boot window again.
 */
export async function sentinel(pid: number, deps: SentinelDeps, l: Limits, foundHealthy = false): Promise<Signal | null> {
  const start = deps.now();
  let strikes = 0;
  let answered = foundHealthy;
  let samples: Sample[] = [];
  let warned = false;
  let checkedAt: number | null = null;
  let findings: string[] = [];
  let checking = false;
  for (;;) {
    if (!deps.alive()) return null;
    const state = deps.state();
    const problem = state?.pid === pid ? await deps.unhealthy(state) : "no state file";
    if (problem === null) {
      answered = true;
      strikes = 0;
    } else if (answered || deps.now() - start >= l.bootMs) {
      if (++strikes >= l.strikes) return { reason: `healthz failed ${strikes} times in a row: ${problem}`, drain: false };
    }

    const routes = deps.notPorted();
    if (routes.length >= l.routes) return { reason: `${routes.length} routes not ported: ${routes.join(", ")}`, drain: true };

    const usage = deps.usage();
    if (usage) {
      const at = deps.now();
      samples.push({ ...usage, at });
      // One sample older than the window stays, so that the window is whole.
      while (samples.length > 1 && at - samples[1]!.at >= l.windowMs) samples = samples.slice(1);
      // Judged only on a whole window: a shorter one says nothing either way.
      if (at - samples[0]!.at >= l.windowMs) {
        const why = overload(samples, l);
        if (why && !warned) deps.warn(why);
        warned = why !== null;
      }
    }

    if (answered && !checking && (checkedAt === null || deps.now() - checkedAt >= l.integrityEveryMs)) {
      checking = true;
      checkedAt = deps.now();
      // Beside the probes: a large database takes longer than one beat.
      void deps.integrity().then((found) => (findings = found)).finally(() => (checking = false));
    }
    if (findings.length > 0) return { reason: `integrity_check: ${findings.slice(0, 3).join("; ")}`, drain: false };

    await deps.sleep(l.everyMs);
  }
}
