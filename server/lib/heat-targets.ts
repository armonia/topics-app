/**
 * WHAT THE HEAT LADDER MAY STOP: the agents' commands, and what a `pauseFirst`
 * project left detached. Both pass the same screen (never the server, an agent's
 * CLI or a tree somebody outside is connected to), and never a tree with a test
 * run inside. A job weighs what it loads THIS machine: a launch to another one,
 * and everything below it, weighs nothing. Pure: table and lists come in, jobs
 * go out.
 */
import { isRemoteLaunch, type HeatProcess, type HeatRow } from "./heat-jobs";
import type { FreezableRun } from "../services/budget-governor";

export interface HeatTarget {
  id: string;
  name: string;
  project: string | null;
  sessionKey: string | null;
  cpuPct: number;
  hobby: boolean;
  /** What is stopped and continued. */
  run: FreezableRun;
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

export async function heatTargets(input: {
  rows: readonly HeatRow[];
  /** The agents' processes of the same table. */
  processes: readonly HeatProcess[];
  /** Commands already screened by the freezer. */
  commands: readonly FreezableRun[];
  /** Session key → what it left detached. */
  detached: ReadonlyMap<string, readonly number[]>;
  /** Folders of the `pauseFirst` projects. */
  hobbies: readonly string[];
  /** The command `offload-guard.json` routes work elsewhere with, if any. */
  launcher?: string;
  /** The freezer's screen for one tree (`swap-freeze.ts`). */
  stoppable: (pid: number) => Promise<boolean>;
}): Promise<HeatTarget[]> {
  const { rows, processes, hobbies } = input;
  const out: HeatTarget[] = [];
  const covered = new Set<number>();
  const elsewhere = new Set<number>();
  for (const r of rows) {
    if (!elsewhere.has(r.pid) && isRemoteLaunch(r.command, input.launcher)) for (const pid of treeOf(rows, r.pid)) elsewhere.add(pid);
  }

  function jobOf(run: FreezableRun): HeatTarget | null {
    const tree = treeOf(rows, run.pid);
    const inside = processes.filter((p) => tree.has(p.pid));
    if (inside.some((p) => p.kind === "test")) return null;
    const heaviest = [...inside].sort((a, b) => b.cpuPct - a.cpuPct)[0];
    if (!heaviest) return null;
    const root = inside.find((p) => p.root)?.root ?? null;
    return {
      id: run.id,
      name: heaviest.name,
      project: root ? root.split("/").pop()! : null,
      sessionKey: heaviest.sessionKey,
      cpuPct: inside.reduce((n, p) => (elsewhere.has(p.pid) ? n : n + p.cpuPct), 0),
      hobby: inside.some((p) => hobbies.some((h) => p.command.includes(`${h}/`))),
      run,
    };
  }

  for (const run of input.commands) {
    for (const pid of treeOf(rows, run.pid)) covered.add(pid);
    const job = jobOf(run);
    if (job) out.push(job);
  }
  for (const pids of input.detached.values()) {
    for (const pid of pids) {
      if (covered.has(pid)) continue;
      const job = jobOf({ id: `detached:${pid}`, pid, name: "detached", startedAt: 0 });
      if (!job?.hobby || !(await input.stoppable(pid))) continue;
      for (const p of treeOf(rows, pid)) covered.add(p);
      out.push({ ...job, run: { ...job.run, name: job.name } });
    }
  }
  return out;
}
