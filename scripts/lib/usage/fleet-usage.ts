/**
 * Fleet usage: how much machine the SERVER SIDE of Topics is really using.
 *
 * WHY THIS EXISTS: `/api/system/status` used to report `process.memoryUsage().rss`,
 * i.e. the Bun process and nothing else. Measured on a live box that reads ~87 MB
 * while the work the server actually owns (the detached pty-bridge and the whole
 * tree of `claude` CLIs, MCP servers and headless Chromes hanging off it, plus the
 * ai-bridge and the WebRTC sidecar) was ~5 GB across ~95 processes. The one number
 * the status bar exists to show was off by roughly 50x.
 *
 * The desktop shell has the same problem SOLVED on its side (`perf_metrics` in
 * desktop-tauri walks the macOS "responsible process" set and sums footprint), but
 * that set covers the shell and its WKWebView XPC services only: the sidecars are
 * launchd-reparented children of the SERVER and never appear in it. This module is
 * the server's half of the same answer.
 *
 * ATTRIBUTION: on macOS we use `responsibility_get_pid_responsible_for_pid` (the
 * same kernel call the Tauri shell uses). This survives launchd reparenting: a
 * detached pty-bridge still names the server as its responsible process. Processes
 * where resp==server.pid form the server set; processes where resp==sidecar.pid
 * form the sidecar set. Two sets defined by two roots are disjoint by construction,
 * no subtraction needed. On non-macOS we fall back to socket-path matching + ppid
 * walking (the original logic), which is imprecise but always worked there.
 *
 * THREE AXES:
 *  - server root: the Bun process and its direct children
 *  - sidecars: pty-bridge, ai-bridge, WebRTC (identified by socket path)
 *  - scripts: agent-launched work (registered via registerFleetScriptSource),
 *    EXCLUDED from the server total so the UI can show it separately
 *
 * METRIC HONESTY (revised 2026-08-04): we sum `phys_footprint` where the kernel
 * exposes it, falling back to `ps rss` only where it does not. `memMetric` says
 * which metric landed in the total so the client can label it instead of guessing.
 */

import { createDetachedLineage } from "../bridge/detached-lineage";
import { createReapedCpu } from "../bridge/reaped-children-cpu";
import { machineCores } from "./machine-cores";
import { machineCpuPct } from "../bridge/machine-cpu";
import { readProcCpuSeconds } from "../bridge/process-times";
import {
  type FleetKind,
  type FleetSessionRef,
  type FleetScriptRef,
  type FleetUsage,
  type PsRow,
  parsePsRows,
  summarizeFleet,
} from "./fleet-summary";
import { recordServerSpawn } from "../bridge/spawn-metrics";

const isWindows = process.platform === "win32";

/** Core logici della macchina. Passa da `machine-cores.ts` e non da `cpus()`
 *  perché quella lettura, sotto carico, sa tornare vuota: qui il danno sarebbe
 *  silenzioso e al contrario: `cpuPercent` è normalizzato su questo numero,
 *  quindi una macchina creduta da un core fa SOTTOSTIMARE la CPU della flotta,
 *  e il freno che la legge resterebbe largo proprio quando deve stringere. */
const CPU_CORES = () => machineCores();

const sockets = new Map<FleetKind, string>();

/**
 * Declare "the process whose command line contains this socket path is one of
 * ours". Called at module scope by each sidecar client. Idempotent; the last
 * registration wins (a socket path is recomputed only when the data dir changes,
 * which in practice means a different process entirely).
 */
export function registerFleetSocket(kind: FleetKind, socketPath: string): void {
  if (socketPath) sockets.set(kind, socketPath);
}

/** Da dove arrivano le sessioni al momento del campionamento.
 *
 *  E' un seam, non un import diretto, per la stessa ragione per cui i sidecar si
 *  registrano da soli: `routes/terminal.ts` importa gia' questo modulo, e
 *  importarlo all'indietro chiuderebbe il ciclo. Assente => nessuna attribuzione
 *  per sessione, e tutto il resto continua a funzionare come prima. */
let sessionSource: (() => FleetSessionRef[]) | null = null;

/** Da dove arrivano i processi-script al momento del campionamento.
 *  Stesso pattern di sessionSource. Assente => scriptsMB = 0. */
let scriptSource: (() => FleetScriptRef[]) | null = null;

/** Known project paths, so foreign processes can be pinned on one by cwd. Same seam pattern as the sources above. */
let projectSource: (() => string[]) | null = null;

/** @internal Test seam: forget every registration (unit tests register their own). */
export function _resetFleetSockets(): void {
  sockets.clear();
  sessionSource = null;
  projectSource = null;
  scriptSource = null;
}

/** Resolve the registered sockets to live pids using one `ps` snapshot. */
export function resolveFleetRoots(rows: PsRow[], selfPid: number): { kind: FleetKind | "server"; pid: number }[] {
  const roots: { kind: FleetKind | "server"; pid: number }[] = [{ kind: "server", pid: selfPid }];
  for (const [kind, sock] of sockets) {
    // The sidecar's own command line contains `--socket <path>`. Skip ourselves:
    // the server never carries the socket on its argv, but a future refactor
    // might, and billing the server twice would be silent double counting.
    const hit = rows.find(r => r.pid !== selfPid && r.command.includes(sock));
    if (hit) roots.push({ kind, pid: hit.pid });
  }
  return roots;
}

// One snapshot shared by every caller in a window. The status endpoint is polled
// at 5s by the status bar and faster by the dropdown; `ps -axo … command=` over
// ~500 processes is cheap but not free, so it is not run per request.
let cached: FleetUsage | null = null;
let cachedAt = 0;
const FLEET_TTL_MS = 4000;

/**
 * `phys_footprint` of a pid in KB — the same figure Activity Monitor shows
 * in the "Memory" column, and the same one the Tauri shell already uses for
 * its half (`proc_pid_rusage` in `desktop-tauri/src-tauri/src/lib.rs`).
 *
 * THE BUG THAT CLOSED THIS, measured on 2026-08-04: the bar was adding the
 * shell's footprint to the server side's `ps rss` sum — TWO DIFFERENT
 * METRICS shown as one total. The point isn't that one is lower: it's that
 * adding them means nothing. Measured on the server tree (19 processes):
 * 2.07 GB of `rss` against 1.17 GB of footprint, 44% less.
 *
 * The two diverge in BOTH directions, so don't expect a fixed sign: `rss`
 * counts every SHARED page once per process (and the server side is a tree
 * of processes sharing the same Bun runtime — hence the -44% here), but it
 * does NOT count what the kernel has compressed or swapped out, which the
 * footprint does include. On the same machine, summing ALL processes, the
 * footprint came out 3x the `rss`, precisely because of compressed memory.
 *
 * `null` when the platform can't answer (non-macOS, or a Bun without FFI):
 * the caller falls back to `rss`, which is imprecise but exists everywhere
 * — a stale estimate beats no number at all.
 */
const rusageReader: (offset: number) => (pid: number) => number | null = (() => {
  if (isWindows) return () => () => null;
  try {
    // rusage_info_v2: 16 byte di uuid, poi `uint64_t`; `ri_phys_footprint` è il
    // settimo dopo l'uuid → offset 16 + 7*8 = 72, `ri_resident_size` il sesto → 64.
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- bun:ffi loaded inside the try, so a runtime without it reads null instead of failing the module load
    const { dlopen, FFIType } = require("bun:ffi") as typeof import("bun:ffi");
    const lib = dlopen("/usr/lib/libSystem.dylib", {
      proc_pid_rusage: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
    });
    const buf = new BigUint64Array(64);
    const view = new DataView(buf.buffer);
    return (offset: number) => (pid: number): number | null => {
      try {
        // RUSAGE_INFO_V2 = 2. Non-zero = pid morto o non interrogabile.
        if (lib.symbols.proc_pid_rusage(pid, 2, buf) !== 0) return null;
        const bytes = view.getBigUint64(offset, true);
        return bytes > 0n ? Number(bytes / 1024n) : null;
      } catch {
        return null;
      }
    };
  } catch {
    // Nessuna FFI: si resta su `rss` senza far rumore.
    return () => () => null;
  }
})();

export const procFootprintKB: (pid: number) => number | null = rusageReader(72);

/**
 * `responsibility_get_pid_responsible_for_pid`: dato un pid, restituisce il pid
 * del processo "responsabile" secondo macOS. Sopravvive al reparenting a launchd:
 * un sidecar reparentato a pid 1 mantiene il server come responsible pid.
 *
 * Costo: ~2 ms su ~950 pid (misurato). Nessun fork, nessun `ps`.
 *
 * `null` quando la piattaforma non e' macOS o la FFI non e' disponibile. In quel
 * caso `finish()` passa `undefined` a `summarizeFleet` che ricade sul ppid walk.
 */
const { responsiblePidFn, responsiblePidAvailable } = (() => {
  if (isWindows || process.platform !== "darwin") {
    return { responsiblePidFn: (_: number): number | null => null, responsiblePidAvailable: false };
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- bun:ffi loaded inside the try, so a runtime without it reads null instead of failing the module load
    const { dlopen, FFIType } = require("bun:ffi") as typeof import("bun:ffi");
    const lib = dlopen("/usr/lib/libSystem.dylib", {
      responsibility_get_pid_responsible_for_pid: { args: [FFIType.i32], returns: FFIType.i32 },
    });
    const fn = (pid: number): number | null => {
      try {
        const r = lib.symbols.responsibility_get_pid_responsible_for_pid(pid);
        // -1 = pid non trovato o zombi, 0 = non applicabile.
        return r > 0 ? r : null;
      } catch { return null; }
    };
    return { responsiblePidFn: fn, responsiblePidAvailable: true };
  } catch {
    return { responsiblePidFn: (_: number): number | null => null, responsiblePidAvailable: false };
  }
})();

/**
 * Working directory of a pid, or null. Linux reads `/proc/<pid>/cwd`; macOS asks
 * `proc_pidinfo(PROC_PIDVNODEPATHINFO)` (flavor 9), whose first path (the cwd)
 * starts at byte 152 of the struct. Windows has no cheap answer: null.
 */
export const procCwd: (pid: number) => string | null = (() => {
  if (isWindows) return () => null;
  if (process.platform === "linux") {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- sync readlink, no async hop inside the ps pass
    const { readlinkSync } = require("node:fs") as typeof import("node:fs");
    return (pid: number): string | null => { try { return readlinkSync(`/proc/${pid}/cwd`); } catch { return null; } };
  }
  if (process.platform !== "darwin") return () => null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- bun:ffi loaded inside the try, so a runtime without it reads null
    const { dlopen, FFIType } = require("bun:ffi") as typeof import("bun:ffi");
    const lib = dlopen("/usr/lib/libSystem.dylib", {
      proc_pidinfo: { args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    });
    const SIZE = 2352; // sizeof(struct proc_vnodepathinfo)
    const buf = new Uint8Array(SIZE);
    return (pid: number): string | null => {
      try {
        if (lib.symbols.proc_pidinfo(pid, 9, 0n, buf, SIZE) < 152 + 1) return null;
        let end = 152;
        while (end < 152 + 1024 && buf[end] !== 0) end++;
        return end > 152 ? new TextDecoder().decode(buf.subarray(152, end)) : null;
      } catch { return null; }
    };
  } catch {
    return () => null;
  }
})();

/** Lettura precedente dei secondi di CPU per pid: e' la BASE da cui si ricava
 *  la percentuale istantanea. Senza, si potrebbe solo riportare la media di
 *  vita di `ps pcpu`, che e' il difetto che questo modulo aveva. */
let prevSample: { at: number; byPid: Map<number, number> } | null = null;

/**
 * Beyond this deadline, `ps` is stalled along with the machine.
 *
 * On 21/09/2026 a looping `next dev` process filled swap to 98% and this
 * `Bun.spawn` hung for minutes. `GET /api/system/status` took 399 seconds, and
 * the awaited process stalled Bun's loop, making every other request appear
 * offline too.
 *
 * The same probe drives the server's swap guard, which therefore went blind
 * exactly when needed. The incident produced 84 "ps did not answer" entries.
 *
 * Five seconds matches `readProcessProbe` in `routes/processes.ts`. Outside an
 * emergency, `ps` measured about 0.1 seconds for roughly 870 processes, so
 * ordinary slowness cannot hit this deadline.
 */
const PS_TIMEOUT_MS = 5000;

/** The command launched by `snapshot`. Tests inject it because proving that a
 * hanging `ps` cannot block the server requires a process that really hangs;
 * forcing the host into swap thrashing is not an acceptable fixture. */
export type PsSpawner = () => {
  stdout: ReadableStream | null;
  exited: Promise<number>;
  // Match Bun's signature (`Signals`, not `string`) so the test double remains
  // type-compatible with the real process.
  kill: (exitCode?: number | NodeJS.Signals) => void;
};

const defaultPsSpawner: PsSpawner = () => {
  recordServerSpawn("other", "fleetUsage");
  return Bun.spawn(["ps", "-axo", "pid=,ppid=,rss=,pcpu=,time=,command="], { stdout: "pipe", stderr: "ignore" });
};

export async function snapshot(spawn: PsSpawner = defaultPsSpawner, timeoutMs = PS_TIMEOUT_MS): Promise<PsRow[]> {
  const proc = spawn();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      // Killing it is part of the fix: a stalled probe still competes for RAM.
      try { proc.kill("SIGKILL"); } catch { /* it may already have exited */ }
      reject(new Error("ps probe timed out"));
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
  });
  let text: string;
  try {
    text = await Promise.race([
      (async () => {
        const out = await new Response(proc.stdout).text();
        await proc.exited;
        return out;
      })(),
      deadline,
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  const rows = parsePsRows(text);
  // Footprint dove il kernel lo sa dire; `rssKB` resta il ripiego (vedi
  // `procFootprintKB`). Si arricchisce QUI, non dentro `parsePsRows`, perche'
  // quella e' pura e il test la guida con una tabella sintetica.
  for (const r of rows) {
    const fp = procFootprintKB(r.pid);
    if (fp !== null) r.footprintKB = fp;
    // Linux `ps time=` counts whole seconds: the kernel's own counter has hundredths.
    const cpu = readProcCpuSeconds(r.pid);
    if (cpu !== null) r.cpuSeconds = cpu;
  }
  return rows;
}

/** CPU % di un pid fra due letture. Un pid mai visto prima non ha una base e
 *  restituisce `null` — NON MISURATO, che non è «misurato, zero»: un processo
 *  appena nato non ha ancora un delta da cui ricavare una percentuale.
 *
 *  I totali continuano a trattarlo come 0 (era già così, e sommare «non lo so»
 *  non ha senso), ma l'attribuzione per sessione se ne accorge e lo dichiara
 *  invece di far passare una sessione appena avviata per ferma. */
function makeInstantCpu(base: { at: number; byPid: Map<number, number> } | null, nowMs: number) {
  const dt = base ? (nowMs - base.at) / 1000 : 0;
  if (!base || dt <= 0) return undefined;
  return (row: PsRow): number | null => {
    const before = base.byPid.get(row.pid);
    if (before === undefined) return null;
    const d = row.cpuSeconds - before;
    return d > 0 ? (d / dt) * 100 : 0;
  };
}

const lineage = createDetachedLineage();
let detached = new Map<string, number[]>();

/** Adds to each session what it left detached, and a session for a chat that has only that left. */
function withDetached(sessions: FleetSessionRef[], rows: PsRow[]): FleetSessionRef[] {
  try {
    detached = lineage.observe(rows, sessions.map((s) => ({ sessionKey: s.sessionId, pid: s.pid })), resolveFleetRoots(rows, process.pid).map((r) => r.pid));
  } catch { return sessions; }
  const known = new Set(sessions.map((s) => s.sessionId));
  const out = sessions.map((s) => (detached.has(s.sessionId) ? { ...s, extraPids: detached.get(s.sessionId) } : s));
  for (const [sessionKey, pids] of detached) {
    if (!known.has(sessionKey)) out.push({ sessionId: sessionKey, name: sessionKey, pid: pids[0]!, extraPids: pids.slice(1) });
  }
  return out;
}

let reapedCpu = createReapedCpu();
let reapedAt: number | null = null;

/** CPU reaped by the processes under our sidecars and sessions since the last reading, on the machine's 0-100 scale. */
function reapedPercent(rows: PsRow[], sessions: FleetSessionRef[], nowMs: number, cores: number): number {
  try {
    const children = new Map<number, number[]>();
    for (const r of rows) {
      const kids = children.get(r.ppid);
      if (kids) kids.push(r.pid); else children.set(r.ppid, [r.pid]);
    }
    const ours = new Set<number>();
    const stack = [...resolveFleetRoots(rows, process.pid).map((r) => r.pid), ...sessions.map((s) => s.pid)];
    while (stack.length) {
      const pid = stack.pop()!;
      if (ours.has(pid)) continue;
      ours.add(pid);
      for (const c of children.get(pid) ?? []) stack.push(c);
    }
    // The server's own reaped children are already in `shortLivedCpuPercent`.
    ours.delete(process.pid);
    const seconds = reapedCpu(rows, ours);
    const dt = reapedAt == null ? 0 : (nowMs - reapedAt) / 1000;
    reapedAt = nowMs;
    return dt > 0 ? (seconds / dt / Math.max(1, cores)) * 100 : 0;
  } catch { return 0; }
}

function finish(
  rows: PsRow[],
  base: { at: number; byPid: Map<number, number> } | null,
  nowMs: number,
): FleetUsage {
  // Una sorgente che esplode non deve portarsi dietro tutta la misura: senza
  // sessioni/script si perde la lente, non il totale.
  const sessions = withDetached((() => { try { return sessionSource?.() ?? []; } catch { return []; } })(), rows);
  const scripts = (() => { try { return scriptSource?.() ?? []; } catch { return []; } })();

  const projectPaths = (() => { try { return projectSource?.() ?? []; } catch { return []; } })();
  const summary = {
    ...summarizeFleet(
      rows,
      resolveFleetRoots(rows, process.pid),
      makeInstantCpu(base, nowMs),
      CPU_CORES(),
      sessions,
      scripts,
      // Usa il responsible pid su macOS (FFI disponibile), ppid walk altrove.
      responsiblePidAvailable ? responsiblePidFn : undefined,
      { cwdOf: procCwd, projectPaths },
    ),
    supported: true,
  };
  // Short-lived children of ours are in no `ps` row at either end of the window:
  // add what the kernel billed to the server's reaped children, as OUR cpu.
  const shortLived = shortLivedCpuPercent(nowMs, summary.cpuCores);
  // The same for what the sidecars and the agents' CLIs reaped: their children are not ours to wait for.
  const reaped = reapedPercent(rows, sessions, nowMs, summary.cpuCores);
  const ours = { ...summary, cpuPercent: summary.cpuPercent + shortLived + reaped };
  const usage = { ...ours, otherCpuPercent: otherFloorFromTicks(ours) };
  cached = usage;
  cachedAt = Date.now();
  return usage;
}

/**
 * Where the machine's CPU comes from, injectable for a test. The kernel's tick
 * counters (`machine-cpu.ts`) see every process, including the ones born and
 * dead between two `ps` readings (a `tsc` or a test shard shorter than the
 * interval), which the `ps time` delta counts as zero.
 */
const machineCpuSource: () => number | null = () => { try { return machineCpuPct(); } catch { return null; } };

/**
 * Cumulative user+system CPU seconds of every child the server has waited for
 * (`getrusage(RUSAGE_CHILDREN)`), through FFI like the other kernel readers in
 * this file. Neither Bun nor Node expose it, but libc does. `null` where there
 * is no FFI (Windows, a runtime without `bun:ffi`).
 *
 * struct rusage starts with two timevals (utime at 0, stime at 16). The usec
 * field is read as an int32 at +8, which is right for the 32-bit darwin field
 * and for the low half of the 64-bit linux one (little endian).
 */
const readChildrenCpuSeconds: () => number | null = (() => {
  if (isWindows) return () => null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- bun:ffi loaded inside the try, so a runtime without it reads null instead of failing the module load
    const { dlopen, FFIType } = require("bun:ffi") as typeof import("bun:ffi");
    const lib = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.dylib" : "libc.so.6", {
      getrusage: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
    });
    const buf = new BigUint64Array(32);
    const view = new DataView(buf.buffer);
    const RUSAGE_CHILDREN = -1;
    return (): number | null => {
      try {
        if (lib.symbols.getrusage(RUSAGE_CHILDREN, buf) !== 0) return null;
        const at = (o: number) => Number(view.getBigInt64(o, true)) + view.getInt32(o + 8, true) / 1e6;
        return at(0) + at(16);
      } catch { return null; }
    };
  } catch {
    return () => null;
  }
})();

/** Where the children's CPU seconds come from, injectable for a test. */
const childrenCpuSource: () => number | null = readChildrenCpuSeconds;

let prevChildren: { at: number; seconds: number } | null = null;

/**
 * CPU of our own processes that were born AND reaped between two readings (a
 * `tsc`, a git call, a test shard): the `ps time` delta counts them as zero,
 * because no row exists at either end. The kernel keeps their time in the
 * server's RUSAGE_CHILDREN, so the delta of that counter over the window, as a
 * percent of the whole machine, is what `ps` missed. A child that lived across
 * the window and exited inside it is counted here for its whole life, not only
 * for the window: a slight over-count, on the side where the gate is careful.
 * No base yet (first reading) or no FFI: 0, as before.
 */
export function shortLivedCpuPercent(nowMs: number, cores: number): number {
  const seconds = (() => { try { return childrenCpuSource(); } catch { return null; } })();
  if (seconds == null || !Number.isFinite(seconds)) return 0;
  const base = prevChildren;
  prevChildren = { at: nowMs, seconds };
  if (!base) return 0;
  const dt = (nowMs - base.at) / 1000;
  const d = seconds - base.seconds;
  if (dt <= 0 || d <= 0) return 0;
  return (d / dt / Math.max(1, cores)) * 100;
}

/**
 * THE OTHERS' CPU, never lower than what the kernel says is left once ours is
 * taken off: `machine - ours`. Ours includes the short-lived children of the
 * server (see `shortLivedCpuPercent`), so they are no longer billed to "others".
 */
function otherFloorFromTicks(u: { cpuPercent: number; scriptsCpuPercent: number; otherCpuPercent: number }): number {
  const machine = machineCpuSource();
  if (machine == null || !Number.isFinite(machine)) return u.otherCpuPercent;
  return Math.max(u.otherCpuPercent, machine - u.cpuPercent - u.scriptsCpuPercent);
}

/**
 * Clears the fleet cache and the CPU base. It exists for the bench: without it
 * every case would inherit the reading of the one before, and the COLD path —
 * the only one that can stampede — would never be reachable twice.
 * @internal
 */
export function _resetFleetUsageCache(): void {
  cached = null;
  cachedAt = 0;
  prevSample = null;
  prevChildren = null;
  reapedCpu = createReapedCpu();
  reapedAt = null;
  inFlight = null;
}

/**
 * The read in flight, shared with everyone who arrives while it is running.
 *
 * THE DEFECT THIS CLOSES, measured 2026-08-26. The comment above `cached`
 * states the contract in its own words: "one snapshot shared by every caller in
 * a window ... it is not run per request". With a FULL cache that held. With an
 * EMPTY one it did not: `fleetLoadSync` fires `void getFleetUsage()` on every
 * request that finds the cache cold, none of those callers could see the
 * others, and each ran its own `ps -axo` over ~500 processes plus one
 * `proc_pid_rusage` per row. Measured on the bench: twenty concurrent callers
 * made FORTY readings. A freshly started server taking a burst pays that dozens
 * of times over for a single answer.
 *
 * Writing the cache was NOT the problem, and that is worth saying because it
 * looked like it was: the first-sample path returns early, but it returns
 * through `finish()`, which writes `cached`. The hole was only the missing
 * sharing between callers arriving while a read is already under way.
 *
 * HOW IT SURFACED: `check:route-latency` refused to measure
 * (`dispatch_capacity` 1.34 ms against a 0.8 ms ceiling) and said "remeasure on
 * a quiet machine". It was not the machine: the SECOND pass read 0.34 ms — the
 * baseline — at load 14 as at load 8, three runs out of three. Between the two
 * passes exactly one thing changes: the cache.
 */
let inFlight: Promise<FleetUsage> | null = null;

export async function getFleetUsage(take: () => Promise<PsRow[]> = snapshot, maxAgeMs = FLEET_TTL_MS): Promise<FleetUsage> {
  const unsupported: FleetUsage = { processCount: 0, memoryMB: 0, cpuPercent: 0, cpuCores: CPU_CORES(), memMetric: "rss", roots: [], sessions: [], scriptsMB: 0, scriptsProcessCount: 0, scriptsCpuPercent: 0, otherCpuPercent: 0, otherByProject: [], supported: false };
  if (isWindows) return unsupported;
  if (cached && Date.now() - cachedAt < maxAgeMs) return cached;
  // A caller arriving mid-read WAITS for that one instead of opening its own:
  // this is the single line that turns "one snapshot per window" from a comment
  // into a fact. Cleared in `finally`, so a failure cannot leave a settled
  // promise standing that would then be served forever.
  if (inFlight) return inFlight;
  inFlight = readFleet(take, unsupported).finally(() => { inFlight = null; });
  return inFlight;
}

async function readFleet(take: () => Promise<PsRow[]>, unsupported: FleetUsage): Promise<FleetUsage> {
  const now = Date.now();
  try {
    const rows = await take();
    if (!rows.length) return cached ?? unsupported;

    // INSTANTANEOUS CPU, not the lifetime average.
    //
    // This used to sum `ps pcpu`, which on macOS is the average over the
    // process's ENTIRE LIFETIME: a CLI that churned for an hour stays high
    // forever even at rest, and the fleet sum never comes back down. After a
    // long session the status bar climbed to 318% with the app idle —
    // measured on 2026-08-02, with `top` giving 8% for the same process.
    //
    // It's measured by DIFFERENCE instead: `ps time` is cumulative CPU, so
    // (Δseconds of CPU / Δwall time) × 100 is the percentage over the window
    // between two readings. On the very first reading there's no base yet,
    // so two close-together readings are taken: a one-time 200 ms wait beats
    // a made-up number.
    let base = prevSample;
    if (!base) {
      await new Promise((r) => setTimeout(r, 200));
      const second = await take();
      if (second.length) {
        base = { at: now, byPid: new Map(rows.map((r) => [r.pid, r.cpuSeconds])) };
        prevSample = { at: Date.now(), byPid: new Map(second.map((r) => [r.pid, r.cpuSeconds])) };
        return finish(second, base, prevSample.at);
      }
    }
    const sampleNow = { at: now, byPid: new Map(rows.map((r) => [r.pid, r.cpuSeconds])) };
    const usage = finish(rows, base, now);
    prevSample = sampleNow;
    cached = usage;
    // Written at the END of the read: stamping the start would make a slow `ps` look older than it is.
    cachedAt = Date.now();
    return usage;
  } catch {
    // Keep the last good reading rather than flashing a zero through the UI.
    return cached ?? unsupported;
  }
}

