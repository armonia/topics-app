/**
 * THE CONSUMPTION TREE, COMPUTED WHEN SOMEBODY LOOKS.
 *
 * One window for everything, so the rows can be checked against the machine:
 * two process tables with the kernel's tick counters taken at the same instant.
 * A process born inside the window brings all its CPU, one that ended inside it
 * is read on the parent that reaped it. The nesting is
 * `lib/consumption-tree.ts`, the billing is the flat view's own.
 */
import { buildConsumptionTree, findBranch, type QueuedCardRow, type QueuedCommand } from "../lib/consumption-tree";
import { createReapedByPid } from "../../scripts/lib/bridge/reaped-children-cpu";
import { unitKeyOf, type EndedJob } from "../../scripts/lib/bridge/server-jobs";
import { busyPctBetween, type CpuTicks } from "../../scripts/lib/bridge/machine-cpu";
import { redactCommandLine } from "../lib/secret-redaction";
import type { ConsumptionNode, ConsumptionTreeAnswer } from "../../shared/consumption-tree";
import type { SessionConsumptionService } from "./session-consumption";

/** A base older than this would average a long past into "now". */
const MAX_WINDOW_MS = 60_000;
/** Tables closer than this give too few ticks to divide. */
const MIN_WINDOW_MS = 1_000;

export interface TreeTable {
  at: number;
  rows: Array<{ pid: number; ppid: number; memKB: number; cpuSeconds: number; command: string }>;
  ticks: CpuTicks | null;
  /** CPU seconds of the children each pid has reaped, read with the table. */
  childSeconds: ReadonlyMap<number, number> | null;
  roots: { id: string; pid: number }[];
  cores: number;
  responsibleOf?: (pid: number) => number | null;
}

export interface ConsumptionTreeDeps {
  consumption: Pick<SessionConsumptionService, "compute">;
  /** `maxAgeMs`: how old the table may be; without it, as old as its source keeps one. */
  table: (maxAgeMs?: number) => Promise<TreeTable | null>;
  memoryUsedMB: () => Promise<number | null>;
  startedAt: (pid: number) => number | null;
  quota: () => Readonly<Record<string, number>>;
  queuedCommands: () => QueuedCommand[];
  queuedCards: () => QueuedCardRow[];
  isCloud: (machine: string) => boolean;
  /** Commands the server started that have ended, with the CPU they used. */
  endedJobs?: () => readonly EndedJob[];
  projectOfPid?: (pid: number) => string | null;
  supervisedPids?: () => Promise<ReadonlySet<number>>;
}

export function createConsumptionTree(deps: ConsumptionTreeDeps) {
  let prev: TreeTable | null = null;
  let last: ConsumptionTreeAnswer | null = null;
  let inFlight: Promise<ConsumptionTreeAnswer> | null = null;
  let childSeconds: ReadonlyMap<number, number> | null = null;
  const reapedBy = createReapedByPid((pid) => childSeconds?.get(pid) ?? null);

  async function compute(): Promise<ConsumptionTreeAnswer> {
    // The last answer had no CPU: the table shared with the other readers is the same one for seconds, and would
    // give the same answer. A new one is read as soon as the window is wide enough.
    const t = await deps.table(last?.windowS === null ? MIN_WINDOW_MS : undefined);
    if (!t) return { at: Date.now(), windowS: null, root: null, overPct: null };
    if (last && prev && t.at - prev.at < MIN_WINDOW_MS) return last;
    const base = prev && t.at - prev.at <= MAX_WINDOW_MS ? prev : null;
    const dt = base ? (t.at - base.at) / 1000 : null;
    const before = new Map(base?.rows.map((r) => [r.pid, r.cpuSeconds]));
    const rows = t.rows.map((r) => {
      const was = before.get(r.pid);
      // A pid the base did not list (or one recycled) started inside the window: all its CPU is in it.
      const spent = was === undefined || was > r.cpuSeconds ? r.cpuSeconds : r.cpuSeconds - was;
      return { pid: r.pid, ppid: r.ppid, memKB: r.memKB, command: r.command, cpu: dt === null ? null : (spent / dt) * 100 };
    });
    if (!base) reapedBy.reset();
    childSeconds = t.childSeconds;
    const reapedSeconds = reapedBy.observe(t.rows);
    const reaped = new Map([...reapedSeconds].map(([pid, s]) => [pid, dt === null ? 0 : (s / dt) * 100]));
    prev = t;

    // A command that ended inside the window is billed to who ran it, and taken off whoever reaped it.
    const finished = new Map<string, number>();
    const bill = (job: EndedJob, cpu: number) => {
      const key = unitKeyOf(job.owner);
      if (cpu > 0) finished.set(key, (finished.get(key) ?? 0) + cpu);
    };
    const inWindow = base ? (deps.endedJobs?.() ?? []).filter((e) => e.at > base!.at && e.at <= t.at) : [];
    const unmeasured = new Map<number, EndedJob[]>();
    for (const job of inWindow) {
      if (job.cpuSeconds === null) {
        unmeasured.set(job.reaper, [...(unmeasured.get(job.reaper) ?? []), job]);
        continue;
      }
      let cpu = (Math.max(0, job.cpuSeconds - secondsOfTree(base!, job.pid)) / dt!) * 100;
      if (t.childSeconds && base!.childSeconds) {
        const reapedByIt = reaped.get(job.reaper) ?? 0;
        cpu = Math.min(cpu, reapedByIt);
        reaped.set(job.reaper, reapedByIt - cpu);
      }
      bill(job, cpu);
    }
    // Commands with no figure of their own share what their parent reaped, by how long each ran in the window.
    for (const [reaper, jobs] of unmeasured) {
      const reapedByIt = reaped.get(reaper);
      if (!reapedByIt) continue;
      const ran = jobs.map((e) => Math.max(1, e.at - Math.max(e.startedAt, base!.at)));
      const whole = ran.reduce((sum, ms) => sum + ms, 0);
      jobs.forEach((job, n) => bill(job, (reapedByIt * ran[n]!) / whole));
      reaped.delete(reaper);
    }

    const [reading, memMB, supervised] = await Promise.all([
      deps.consumption.compute({ rows, roots: t.roots, cores: t.cores, responsibleOf: t.responsibleOf }, null, [...finished.keys()]),
      deps.memoryUsedMB(),
      deps.supervisedPids?.(),
    ]);
    const built = buildConsumptionTree({
      reading, rows, cores: t.cores, reaped, finished,
      reapedMeasured: !!t.childSeconds && !!base?.childSeconds, projectOfPid: deps.projectOfPid, supervised,
      totalCpuPct: base ? busyPct(base.ticks, t.ticks) : null,
      totalMemMB: memMB,
      startedAt: deps.startedAt, responsibleOf: t.responsibleOf, quota: deps.quota(),
      queuedCommands: deps.queuedCommands(), queuedCards: deps.queuedCards(), isCloud: deps.isCloud, redact: redactCommandLine,
    });
    last = { at: t.at, windowS: dt, root: built.root, overPct: built.overPct };
    return last;
  }

  return {
    /** The whole tree, or the branch of one session (a node id or a chat key); one computation for every reader. */
    async read(session: string | null = null): Promise<ConsumptionTreeAnswer> {
      inFlight ??= compute().finally(() => { inFlight = null; });
      const answer = await inFlight;
      if (session === null) return answer;
      const branch: ConsumptionNode | null = answer.root ? findBranch(answer.root, session) : null;
      return { ...answer, root: branch, overPct: null };
    },
  };
}

/** What a table had already counted of a pid's tree: its own time, its live descendants' and what they reaped. */
function secondsOfTree(table: TreeTable, root: number): number {
  const kids = new Map<number, number[]>();
  for (const r of table.rows) kids.set(r.ppid, [...(kids.get(r.ppid) ?? []), r.pid]);
  const byPid = new Map(table.rows.map((r) => [r.pid, r]));
  let seconds = 0;
  const stack = [root];
  const seen = new Set<number>();
  while (stack.length) {
    const pid = stack.pop()!;
    const row = byPid.get(pid);
    if (!row || seen.has(pid)) continue;
    seen.add(pid);
    seconds += row.cpuSeconds + (table.childSeconds?.get(pid) ?? 0);
    stack.push(...(kids.get(pid) ?? []));
  }
  return seconds;
}

/** `busyPctBetween` rounds to whole points; the quadrature needs the fraction. */
function busyPct(a: CpuTicks | null, b: CpuTicks | null): number | null {
  if (busyPctBetween(a, b) === null || !a || !b) return null;
  return Math.min(100, Math.max(0, ((b.busy - a.busy) / (b.total - a.total)) * 100));
}
