/**
 * THE CONSUMPTION TREE, COMPUTED WHEN SOMEBODY LOOKS.
 *
 * One window for everything, so the rows can be checked against the machine:
 * two process tables with the kernel's tick counters taken at the same instant.
 * A process born inside the window brings all its CPU, one that ended inside it
 * is read on the parent that reaped it. The nesting is
 * `lib/consumption-tree.ts`, the billing is the flat view's own.
 */
import { buildConsumptionTree, findBranch, type QueuedCard, type QueuedCommand } from "../lib/consumption-tree";
import { createReapedByPid } from "../lib/reaped-children-cpu";
import { busyPctBetween, type CpuTicks } from "../lib/machine-cpu";
import { redactSecrets } from "../lib/secret-redaction";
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
  table: () => Promise<TreeTable | null>;
  memoryUsedMB: () => Promise<number | null>;
  startedAt: (pid: number) => number | null;
  quota: () => Readonly<Record<string, number>>;
  queuedCommands: () => QueuedCommand[];
  queuedCards: () => QueuedCard[];
  isCloud: (machine: string) => boolean;
}

export function createConsumptionTree(deps: ConsumptionTreeDeps) {
  let prev: TreeTable | null = null;
  let last: ConsumptionTreeAnswer | null = null;
  let inFlight: Promise<ConsumptionTreeAnswer> | null = null;
  let childSeconds: ReadonlyMap<number, number> | null = null;
  const reapedBy = createReapedByPid((pid) => childSeconds?.get(pid) ?? null);

  async function compute(): Promise<ConsumptionTreeAnswer> {
    const t = await deps.table();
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

    const [reading, memMB] = await Promise.all([
      deps.consumption.compute({ rows, roots: t.roots, cores: t.cores, responsibleOf: t.responsibleOf }),
      deps.memoryUsedMB(),
    ]);
    const built = buildConsumptionTree({
      reading, rows, cores: t.cores, reaped,
      totalCpuPct: base ? busyPct(base.ticks, t.ticks) : null,
      totalMemMB: memMB,
      startedAt: deps.startedAt, responsibleOf: t.responsibleOf, quota: deps.quota(),
      queuedCommands: deps.queuedCommands(), queuedCards: deps.queuedCards(), isCloud: deps.isCloud, redact: redactSecrets,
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

/** `busyPctBetween` rounds to whole points; the quadrature needs the fraction. */
function busyPct(a: CpuTicks | null, b: CpuTicks | null): number | null {
  if (busyPctBetween(a, b) === null || !a || !b) return null;
  return Math.min(100, Math.max(0, ((b.busy - a.busy) / (b.total - a.total)) * 100));
}
