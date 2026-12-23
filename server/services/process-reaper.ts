/**
 * The runner of the opt-in process reaper: gathers the facts, asks the pure
 * rule in `server/lib/process-reaper.ts`, sends the signals.
 *
 * Every machine-touching step is injected, so the test mounts THIS chain with a
 * fake `ps` and a `kill` that records: the real chain minus the trigger.
 *
 * Off by default. A disabled pass reads nothing and signals nothing, and it
 * also forgets the swap samples, so turning the reaper on later starts the
 * strike count from zero instead of from stale readings.
 */

import { existsSync, readFileSync, readlinkSync } from "node:fs";
import {
  devServerCandidates,
  leftoverCandidates,
  parsePsRows,
  planProcessReap,
  protectedPids,
  swapEmergency,
  type ProcessReaperSettings,
  type ReapTarget,
  type ReaperFacts,
} from "../lib/process-reaper";
import { parseSwapTotalMB, parseSwapUsedMB } from "./mem-signal";

export interface ProcessReaperDeps {
  settings(): ProcessReaperSettings;
  /** Raw `ps -axo pid=,ppid=,uid=,etime=,pcpu=,rss=,command=`, or null when it could not be read. */
  snapshot(): string | null | Promise<string | null>;
  ownPid: number;
  ownUid: number;
  trackedPids(): readonly number[];
  protectedPorts(): readonly number[];
  listeners(): Promise<readonly { pid: number; port: number }[]>;
  cwdExists(pids: readonly number[]): Promise<Map<number, boolean>>;
  establishedTcp(pids: readonly number[]): Promise<Map<number, number>>;
  swapPercent(): Promise<number | null>;
  /** The trigger. Injected: a test must not be able to kill anything. */
  kill(pid: number, signal: "SIGTERM" | "SIGKILL"): void;
  /** True while `pid` still runs `command`: guards the SIGKILL against a recycled pid. */
  stillSame(pid: number, command: string): boolean | Promise<boolean>;
  sleep(ms: number): Promise<void>;
  graceMs: number;
  log(msg: string): void;
}

export interface ReapPassResult {
  status: "disabled" | "no-snapshot" | "done";
  targets: ReapTarget[];
  /** Pids that received SIGTERM. Empty in dry-run. */
  terminated: number[];
  /** Pids that needed SIGKILL after the grace period. */
  forced: number[];
}

const PREFIX = "[process-reaper]";

export function createProcessReaper(deps: ProcessReaperDeps): { pass(): Promise<ReapPassResult> } {
  const swapSamples: (number | null)[] = [];

  return {
    async pass(): Promise<ReapPassResult> {
      const settings = deps.settings();
      if (!settings.enabled) {
        swapSamples.length = 0;
        return { status: "disabled", targets: [], terminated: [], forced: [] };
      }

      swapSamples.push(await deps.swapPercent());
      while (swapSamples.length > settings.strikes) swapSamples.shift();

      const raw = await deps.snapshot();
      if (raw === null) {
        deps.log(`${PREFIX} could not read the process list: nothing reaped this pass`);
        return { status: "no-snapshot", targets: [], terminated: [], forced: [] };
      }

      const facts: ReaperFacts = {
        rows: parsePsRows(raw),
        ownPid: deps.ownPid,
        ownUid: deps.ownUid,
        trackedPids: deps.trackedPids(),
        protectedPorts: deps.protectedPorts(),
        listeners: await deps.listeners(),
        settings,
      };
      const shield = protectedPids(facts);
      const leftovers = leftoverCandidates(facts, shield);
      const cwdExists = leftovers.length > 0 ? await deps.cwdExists(leftovers.map((r) => r.pid)) : new Map<number, boolean>();
      const heavy = swapEmergency(swapSamples, settings) ? devServerCandidates(facts, shield) : [];
      const establishedTcp = heavy.length > 0 ? await deps.establishedTcp(heavy.map((r) => r.pid)) : new Map<number, number>();

      const targets = planProcessReap({ ...facts, cwdExists, establishedTcp, swapSamples: [...swapSamples] });
      const mode = settings.dryRun ? "dry-run, would kill" : "killing";
      for (const t of targets) deps.log(`${PREFIX} ${mode} pid ${t.pid} (${t.reason}: ${t.detail}): ${t.command}`);
      if (settings.dryRun || targets.length === 0) return { status: "done", targets, terminated: [], forced: [] };

      const terminated: number[] = [];
      for (const t of targets) {
        // Last floor before an irreversible call: 0 is the process group, 1 is init, ownPid is us.
        if (!Number.isSafeInteger(t.pid) || t.pid <= 1 || t.pid === deps.ownPid) continue;
        try {
          deps.kill(t.pid, "SIGTERM");
          terminated.push(t.pid);
        } catch {
          // Already gone between the snapshot and now: the outcome we wanted.
        }
      }
      const forced: number[] = [];
      if (terminated.length > 0) {
        await deps.sleep(deps.graceMs);
        for (const t of targets) {
          if (!terminated.includes(t.pid) || !(await deps.stillSame(t.pid, t.command))) continue;
          try {
            deps.kill(t.pid, "SIGKILL");
            forced.push(t.pid);
            deps.log(`${PREFIX} pid ${t.pid} ignored SIGTERM, sent SIGKILL`);
          } catch {
            // Exited during the check.
          }
        }
      }
      return { status: "done", targets, terminated, forced };
    },
  };
}

// The real probes. Each one answers "unknown" (null, or a missing map entry) on
// any failure, and unknown always keeps the process alive.

// Async on purpose: the reaper runs on a timer, and a blocking spawn there would
// freeze the event loop for the length of every probe.
async function run(cmd: string[]): Promise<{ ok: boolean; code: number; stdout: string; stderr: string } | null> {
  try {
    const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", timeout: 5000, killSignal: "SIGKILL" });
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { ok: code === 0, code, stdout, stderr };
  } catch {
    return null;
  }
}

async function psProcessSnapshot(): Promise<string | null> {
  if (process.platform === "win32") return null;
  const r = await run(["ps", "-axo", "pid=,ppid=,uid=,etime=,pcpu=,rss=,command="]);
  return r?.ok && r.stdout.trim() ? r.stdout : null;
}

/** `lsof -F pn` output: `p<pid>` opens a process, `n<path>` is the name of its file. */
export function parseLsofCwd(out: string): Map<number, string> {
  const map = new Map<number, string>();
  let pid: number | null = null;
  for (const line of out.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid !== null && Number.isSafeInteger(pid)) map.set(pid, line.slice(1));
  }
  return map;
}

async function probeCwdExists(pids: readonly number[]): Promise<Map<number, boolean>> {
  const out = new Map<number, boolean>();
  if (pids.length === 0) return out;
  if (process.platform === "linux") {
    for (const pid of pids) {
      try {
        const target = readlinkSync(`/proc/${pid}/cwd`);
        out.set(pid, !target.endsWith(" (deleted)") && existsSync(target));
      } catch {
        // Not readable: unknown.
      }
    }
    return out;
  }
  const r = await run(["/usr/sbin/lsof", "-a", "-d", "cwd", "-F", "pn", "-p", pids.join(",")]);
  if (!r) return out;
  for (const [pid, path] of parseLsofCwd(r.stdout)) {
    if (path.startsWith("/")) out.set(pid, existsSync(path));
  }
  return out;
}

async function probeEstablishedTcp(pids: readonly number[]): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  if (pids.length === 0) return out;
  if (process.platform === "linux") {
    const r = await run(["ss", "-Htnp", "state", "established"]);
    if (!r?.ok) return out;
    for (const pid of pids) out.set(pid, 0);
    for (const m of r.stdout.matchAll(/pid=(\d+)/g)) {
      const pid = Number(m[1]);
      if (out.has(pid)) out.set(pid, out.get(pid)! + 1);
    }
    return out;
  }
  const r = await run(["/usr/sbin/lsof", "-a", "-nP", "-iTCP", "-sTCP:ESTABLISHED", "-F", "pf", "-p", pids.join(",")]);
  if (!r) return out;
  // lsof exits 1 both when nothing matched and on a real error: only a silent 1 means zero.
  if (!r.ok && !(r.code === 1 && r.stdout.trim() === "" && r.stderr.trim() === "")) return out;
  for (const pid of pids) out.set(pid, 0);
  let pid: number | null = null;
  for (const line of r.stdout.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("f") && pid !== null && out.has(pid)) out.set(pid, out.get(pid)! + 1);
  }
  return out;
}

async function probeSwapPercent(): Promise<number | null> {
  if (process.platform === "linux") {
    try {
      const text = readFileSync("/proc/meminfo", "utf8");
      const total = Number(text.match(/^SwapTotal:\s+(\d+)/m)?.[1] ?? NaN);
      const free = Number(text.match(/^SwapFree:\s+(\d+)/m)?.[1] ?? NaN);
      if (!Number.isFinite(total) || !Number.isFinite(free)) return null;
      return total > 0 ? ((total - free) / total) * 100 : 0;
    } catch {
      return null;
    }
  }
  if (process.platform !== "darwin") return null;
  const r = await run(["/usr/sbin/sysctl", "-n", "vm.swapusage"]);
  if (!r?.ok) return null;
  const used = parseSwapUsedMB(r.stdout);
  const total = parseSwapTotalMB(r.stdout);
  if (used === null || total === null) return null;
  return total > 0 ? (used / total) * 100 : 0;
}

async function processStillSame(pid: number, command: string): Promise<boolean> {
  const r = await run(["ps", "-o", "command=", "-p", String(pid)]);
  return !!r?.ok && r.stdout.trim() === command.trim();
}

/** How often the reaper looks, and how long a SIGTERM gets before SIGKILL. */
const PROCESS_REAPER_EVERY_MS = 5 * 60_000;
const PROCESS_REAPER_GRACE_MS = 10_000;

/**
 * Starts the periodic pass with the real probes. The facts that only the server
 * knows (settings, tracked pids, ports) come from the caller.
 */
export function startProcessReaper(i: {
  settings(): ProcessReaperSettings;
  trackedPids(): readonly number[];
  protectedPorts(): readonly number[];
  listeners(): Promise<readonly { pid: number; port: number }[]>;
}): void {
  if (process.platform === "win32") return;
  const reaper = createProcessReaper({
    ...i,
    snapshot: psProcessSnapshot,
    ownPid: process.pid,
    ownUid: process.getuid?.() ?? -1,
    cwdExists: probeCwdExists,
    establishedTcp: probeEstablishedTcp,
    swapPercent: probeSwapPercent,
    kill: (pid, signal) => { process.kill(pid, signal); },
    stillSame: processStillSame,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    graceMs: PROCESS_REAPER_GRACE_MS,
    log: (m) => console.log(m),
  });
  let running = false;
  const tick = (): void => {
    if (running) return;
    running = true;
    reaper.pass()
      .catch((err) => console.warn(`${PREFIX} pass skipped:`, (err as Error).message))
      .finally(() => { running = false; });
  };
  setInterval(tick, PROCESS_REAPER_EVERY_MS).unref?.();
}
