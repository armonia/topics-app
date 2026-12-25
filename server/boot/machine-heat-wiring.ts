/**
 * The live wiring of `services/machine-heat.ts`: where its readings and its
 * levers come from in the running server. Ticked by the governor's beat.
 *
 * Off with `TOPICS_HEAT=0`, in a quiet copy (it would slow the real server's
 * processes), and on an e2e server, whose runner's load is not
 * what the server is about.
 *
 * Hobby projects (paused first, and the only ones whose detached jobs are
 * paused too) are listed by folder in `<state>/machine-heat.json`:
 * `{ "pauseFirst": ["/path/to/project"] }`.
 */
import os from "node:os";
import { join } from "node:path";
import { writeFileAtomic } from "../lib/atomic-write";
import { detachedSessionPids, lastFleetTable } from "../lib/fleet-usage";
import { agentProcesses, type HeatProcess, type HeatRow } from "../lib/heat-jobs";
import { createHeatSensors } from "../lib/heat-sensors";
import { setBackground } from "../lib/low-priority";
import { machineCores } from "../lib/machine-cores";
import { quietSkip } from "../lib/quiet-mode";
import { listNativeCommands } from "../lib/native-command-registry";
import { readJsonStateFile } from "../lib/state-file";
import { listSessionCliPids } from "../providers/session-pids";
import { listTerminalOwners } from "../routes/terminal";
import type { FreezableRun } from "../services/budget-governor";
import { createMachineHeat, setSharedMachineHeat, type DurationStore, type MachineHeat, type PausableJob } from "../services/machine-heat";
import { machineNoun } from "../services/turn-ceiling";
import type { OutboundMessage } from "../../shared/ws-outbound";

const KEPT_DURATIONS = 5;
const KEPT_JOBS = 200;

/** The last runs of each job, in one JSON file: the server restarts often. */
export function heatHistoryFile(path: string): DurationStore {
  const all = (): Record<string, number[]> => (readJsonStateFile(path, "heat-history") as Record<string, number[]> | null) ?? {};
  return {
    get: (key) => all()[key] ?? [],
    add(key, ms) {
      const data = all();
      const list = [...(data[key] ?? []), ms].slice(-KEPT_DURATIONS);
      delete data[key];
      // Re-inserted last, so the cap drops the jobs not seen for longest.
      const entries = [...Object.entries(data), [key, list] as const].slice(-KEPT_JOBS);
      writeFileAtomic(path, JSON.stringify(Object.fromEntries(entries)));
    },
  };
}

/** Session key → every pid Topics knows it owns. */
function sessionPids(): Map<string, number[]> {
  const out = new Map<string, number[]>();
  const add = (sessionKey: string, pid: number | null) => {
    if (!sessionKey || !pid || pid <= 0) return;
    const list = out.get(sessionKey);
    if (list) list.push(pid); else out.set(sessionKey, [pid]);
  };
  for (const c of listSessionCliPids()) add(c.sessionKey, c.pid);
  for (const c of listNativeCommands()) add(c.sessionKey, c.pid);
  for (const t of listTerminalOwners()) add(t.id, t.pid);
  for (const [sessionKey, pids] of detachedSessionPids()) for (const pid of pids) add(sessionKey, pid);
  return out;
}

/** A pid and everything below it. */
function treeOf(rows: readonly HeatRow[], root: number): Set<number> {
  const tree = new Set([root]);
  for (let grew = true; grew;) {
    grew = false;
    for (const r of rows) if (tree.has(r.ppid) && !tree.has(r.pid)) { tree.add(r.pid); grew = true; }
  }
  return tree;
}

export function wireMachineHeat(deps: {
  broadcast: (frame: OutboundMessage) => void;
  memoryPressure: () => boolean;
  projectPaths: () => string[];
  stateDir: string;
  /** Agent commands that may be stopped, from the governor's own screen. */
  commands: () => Promise<FreezableRun[]>;
  pause: (run: FreezableRun) => Promise<void>;
  resume: (run: FreezableRun) => Promise<void>;
}): MachineHeat | null {
  if (process.env.TOPICS_HEAT?.trim() === "0" || process.env.TOPICS_E2E === "1" || quietSkip("machine heat")) return null;
  const cores = machineCores();
  const sensors = createHeatSensors();
  const roots = () => [...deps.projectPaths(), join(os.homedir(), ".topics", "worktrees")];
  const hobbyRoots = (): string[] => {
    const raw = readJsonStateFile(join(deps.stateDir, "machine-heat.json"), "machine-heat") as { pauseFirst?: unknown } | null;
    return Array.isArray(raw?.pauseFirst) ? raw.pauseFirst.filter((p): p is string => typeof p === "string") : [];
  };

  let rows: HeatRow[] = [];
  let processes: HeatProcess[] = [];
  function readProcesses(): HeatProcess[] {
    const table = lastFleetTable();
    if (!table) return [];
    const cpuOf = table.instantCpu;
    rows = table.rows.map((r) => ({ pid: r.pid, ppid: r.ppid, command: r.command, cpuPct: cpuOf?.(r) ?? 0 }));
    processes = agentProcesses(rows, { serverPid: process.pid, sessions: sessionPids(), roots: [...roots(), ...hobbyRoots()] });
    return processes;
  }

  /** A tree as one job, or null when a test runs inside it. */
  function jobOf(id: string, pid: number, hobbies: readonly string[]): Omit<PausableJob, "pause" | "resume"> | null {
    const tree = treeOf(rows, pid);
    const inside = processes.filter((p) => tree.has(p.pid));
    if (inside.some((p) => p.kind === "test")) return null;
    const heaviest = [...inside].sort((a, b) => b.cpuPct - a.cpuPct)[0];
    if (!heaviest) return null;
    const root = inside.find((p) => p.root)?.root ?? null;
    return {
      id,
      name: heaviest.name,
      project: root ? root.split("/").pop()! : null,
      sessionKey: heaviest.sessionKey,
      cpuPct: inside.reduce((n, p) => n + p.cpuPct, 0),
      hobby: inside.some((p) => hobbies.some((h) => p.command.includes(`${h}/`))),
    };
  }

  /** Commands of the agents, plus what a hobby project left detached. */
  async function pausable(): Promise<PausableJob[]> {
    const hobbies = hobbyRoots();
    const out: PausableJob[] = [];
    const covered = new Set<number>();
    for (const run of await deps.commands()) {
      for (const pid of treeOf(rows, run.pid)) covered.add(pid);
      const job = jobOf(run.id, run.pid, hobbies);
      if (job) out.push({ ...job, pause: () => deps.pause(run), resume: () => deps.resume(run) });
    }
    for (const pids of detachedSessionPids().values()) {
      for (const pid of pids) {
        if (covered.has(pid)) continue;
        const job = jobOf(`detached:${pid}`, pid, hobbies);
        if (!job?.hobby) continue;
        for (const p of treeOf(rows, pid)) covered.add(p);
        const run: FreezableRun = { id: job.id, pid, name: job.name, startedAt: 0 };
        out.push({ ...job, pause: () => deps.pause(run), resume: () => deps.resume(run) });
      }
    }
    return out;
  }

  const heat = createMachineHeat({
    sample: () => sensors(cores, deps.memoryPressure()),
    processes: async () => readProcesses(),
    projectName: (root) => (root ? root.split("/").pop() || null : null),
    // Linux has no way back from a renice, so only macOS moves processes.
    efficiency: (pid, on) => { if (process.platform === "darwin") setBackground(pid, on); },
    pausable,
    durations: heatHistoryFile(join(deps.stateDir, "heat-history.json")),
    machine: machineNoun(),
    onChange: (snapshot) => deps.broadcast({ type: "heat:state", ...snapshot }),
    log: (line) => console.log(`[heat] ${line}`),
  });
  setSharedMachineHeat(heat);
  return heat;
}
