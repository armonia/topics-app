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
import { readFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { writeFileAtomic } from "../../scripts/lib/state/atomic-write";
import { detachedSessionPids, lastFleetTable, responsiblePid } from "../../scripts/lib/usage/fleet-usage";
import { groupOf } from "../lib/process-group";
import { agentProcesses, createPersonalShells, heaviest, type GoneCpu, type HeatProcess, type HeatRow, type PersonalShells } from "../../scripts/lib/usage/heat-jobs";
import { createHeatSensors } from "../lib/heat-sensors";
import { heatTargets } from "../lib/heat-targets";
import { parseOffloadGuardConfig } from "../../scripts/lib/offload-guard";
import { createHeatPriority } from "../lib/heat-priority";
import { setBackground, setBackgroundTree } from "../lib/low-priority";
import { machineCores } from "../../scripts/lib/usage/machine-cores";
import { quietSkip } from "../../scripts/lib/db/quiet-mode";
import { listNativeCommands } from "../lib/native-command-registry";
import { readJsonStateFile } from "../lib/state-file";
import { listSessionCliPids } from "../providers/session-pids";
import { getAgentPtyCliPids, listTerminalOwners } from "../routes/terminal";
import type { FreezableRun } from "../services/budget-governor";
import { createMachineHeat, setSharedMachineHeat, type DurationStore, type MachineHeat, type PausableJob } from "../services/machine-heat";
import { machineNoun, sharedTurnCeiling } from "../services/turn-ceiling";
import { resolveHeatControlEnabled } from "../services/app-settings";
import { topicsHome } from "../../scripts/lib/state/daemon-state";
import type { SwapFreezeLedger } from "../services/swap-freeze-ledger";
import { readStartTimes } from "../lib/process-snapshot";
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

/** The command this user routes work elsewhere with; empty when none is set. */
export function offloadCommand(): string {
  try {
    return parseOffloadGuardConfig(JSON.parse(readFileSync(join(topicsHome(), "offload-guard.json"), "utf8"))).offloadCommand;
  } catch {
    return "";
  }
}

/** The fleet's table as the brakes weigh it: each process with its CPU since the previous reading. */
export function heatRows(table: NonNullable<ReturnType<typeof lastFleetTable>>): HeatRow[] {
  return table.rows.map((r) => ({ pid: r.pid, ppid: r.ppid, pgid: groupOf(r.pid), command: r.command, cpuPct: table.instantCpu?.(r) ?? 0 }));
}

/**
 * The pages an app shows run in processes of the system's own web engine: their weight is the app's, and macOS knows
 * which app answers for them.
 */
function nameWebPages(rows: HeatRow[]): HeatRow[] {
  const commands = new Map(rows.map((r) => [r.pid, r.command]));
  const owner = (r: HeatRow) => (r.command.includes("/com.apple.WebKit.") ? commands.get(responsiblePid(r.pid) ?? 0) : undefined);
  return rows.map((r) => ({ ...r, command: owner(r) ?? r.command }));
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

/** The shells of the person, remembered for as long as the server runs. */
export function machinePersonalShells(): PersonalShells {
  return createPersonalShells(() => {
    const clis = getAgentPtyCliPids();
    return {
      terminals: listTerminalOwners(),
      agents: clis.map((p) => p.sessionId),
      agentPids: clis.map((p) => p.pid),
      rows: lastFleetTable()?.rows ?? [],
      detached: detachedSessionPids(),
    };
  });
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
  /** The person's own shells, shared with the round for stopped orphans. */
  personalShells: PersonalShells;
  /** The freezer's screen for a tree that is not one of its commands. */
  stoppable: (pid: number) => Promise<boolean>;
  /** Where a slowed process is written down, so a restart gives it back its speed. */
  ledger: Pick<SwapFreezeLedger, "slow" | "unslow" | "snapshot">;
}): MachineHeat | null {
  if (process.env.TOPICS_HEAT?.trim() === "0" || process.env.TOPICS_E2E === "1" || quietSkip("machine heat")) return null;
  const cores = machineCores();
  const sensors = createHeatSensors();
  const roots = () => [...deps.projectPaths(), join(os.homedir(), ".topics", "worktrees")];
  const hobbyRoots = (): string[] => {
    const raw = readJsonStateFile(join(deps.stateDir, "machine-heat.json"), "machine-heat") as { pauseFirst?: unknown } | null;
    return Array.isArray(raw?.pauseFirst) ? raw.pauseFirst.filter((p): p is string => typeof p === "string") : [];
  };

  const { personalShells } = deps;
  let rows: HeatRow[] = [];
  let processes: HeatProcess[] = [];
  let gone: GoneCpu = { server: 0, agents: 0 };
  function readProcesses(): HeatProcess[] {
    const table = lastFleetTable();
    if (!table) return [];
    rows = heatRows(table);
    gone = table.gone;
    processes = agentProcesses(rows, { serverPid: process.pid, sessions: sessionPids(), personal: personalShells(), personalJobs: personalShells.jobs(), roots: [...roots(), ...hobbyRoots()] });
    return processes;
  }

  /** Commands of the agents, plus what a hobby project left detached. */
  async function pausable(): Promise<PausableJob[]> {
    const targets = await heatTargets({
      rows,
      processes,
      commands: await deps.commands(),
      detached: detachedSessionPids(),
      hobbies: hobbyRoots(),
      launcher: offloadCommand(),
      stoppable: deps.stoppable,
    });
    return targets.map(({ run, ...job }) => ({ ...job, pause: () => deps.pause(run), resume: () => deps.resume(run) }));
  }

  const priority = createHeatPriority({
    ledger: deps.ledger,
    startTimes: readStartTimes,
    slow: (pid) => setBackground(pid, true),
    speedUpTree: (pid) => setBackgroundTree(pid, false),
  });
  // Linux has no way back from a renice, so only macOS moves processes.
  const efficiency = async (pid: number, on: boolean): Promise<void> => {
    if (process.platform === "darwin") await priority(pid, on);
  };

  const heat = createMachineHeat({
    sample: () => sensors(cores, deps.memoryPressure()),
    processes: async () => readProcesses(),
    projectName: (root) => (root ? root.split("/").pop() || null : null),
    efficiency,
    cores,
    // Still alive under another owner: it gets its speed back. Gone: only the line in the ledger goes.
    forget: (pid) => efficiency(pid, false),
    // Every beat, switch off included: a shell must be seen while it is still open.
    enabled: () => {
      personalShells();
      return resolveHeatControlEnabled();
    },
    heaviest: () => heaviest(nameWebPages(rows), processes, process.pid, gone),
    turnsWaiting: () => sharedTurnCeiling()?.queued().length ?? 0,
    pausable,
    durations: heatHistoryFile(join(deps.stateDir, "heat-history.json")),
    machine: machineNoun(),
    onChange: (snapshot) => deps.broadcast({ type: "heat:state", ...snapshot }),
    log: (line) => console.log(`[heat] ${line}`),
  });
  setSharedMachineHeat(heat);
  return heat;
}
