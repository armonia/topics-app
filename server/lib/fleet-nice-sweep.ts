/**
 * THE CEILING ON THE CHILDREN: whatever hangs under an agent's CLI runs at
 * agent priority, even when it was forked before the CLI was demoted or got
 * out of the inheritance (a daemon started by a tool, a build that resets its
 * own nice). Card d7624d12: the server lost 49 pauses over 10 s in one day
 * with 19% CPU of its own, starved by a load of 60-95 on twelve cores. The
 * server itself cannot be raised without root, so the only lever is to keep
 * the agents' trees below it.
 *
 * The pass reads one `ps` table, walks the descendants of every given CLI pid
 * and renices those whose nice is under AGENT_NICE. Pure selection here, the
 * renice and the table read are injected.
 */
import { AGENT_NICE, lowerPriority } from "./low-priority";

export interface NiceRow { pid: number; ppid: number; nice: number }

/** Parse `ps -axo pid=,ppid=,nice=` output; unreadable lines are skipped. */
export function parseNiceTable(text: string): NiceRow[] {
  const rows: NiceRow[] = [];
  for (const line of text.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(-?\d+)$/);
    if (m) rows.push({ pid: +m[1]!, ppid: +m[2]!, nice: +m[3]! });
  }
  return rows;
}

/** Descendants (not the roots) of `roots` whose nice is below the agent one. */
export function pidsToDemote(rows: readonly NiceRow[], roots: readonly number[], keep: ReadonlySet<number>): number[] {
  const children = new Map<number, NiceRow[]>();
  for (const r of rows) {
    const list = children.get(r.ppid);
    if (list) list.push(r); else children.set(r.ppid, [r]);
  }
  const out: number[] = [];
  const seen = new Set<number>(roots);
  const stack = [...roots];
  while (stack.length) {
    for (const c of children.get(stack.pop()!) ?? []) {
      if (seen.has(c.pid)) continue;
      seen.add(c.pid);
      stack.push(c.pid);
      if (c.nice < AGENT_NICE && !keep.has(c.pid)) out.push(c.pid);
    }
  }
  return out;
}

export interface NiceSweepDeps {
  readTable: () => Promise<NiceRow[] | null>;
  cliPids: () => number[];
  demote: (pid: number) => void;
  /** Pids never touched (the server itself). */
  keep: ReadonlySet<number>;
}

/** One pass; returns how many processes were demoted. */
export async function sweepFleetNice(deps: NiceSweepDeps): Promise<number> {
  const roots = deps.cliPids();
  if (roots.length === 0) return 0;
  const rows = await deps.readTable();
  if (!rows) return 0;
  const pids = pidsToDemote(rows, roots, deps.keep);
  for (const pid of pids) deps.demote(pid);
  return pids.length;
}

export async function readNiceTable(): Promise<NiceRow[] | null> {
  const { captureWithDeadline } = await import("./bounded-capture");
  const capture = await captureWithDeadline(["/bin/ps", "-axo", "pid=,ppid=,nice="], 4_000, { LC_ALL: "C" });
  return capture === null ? null : parseNiceTable(capture.text);
}

export function defaultNiceSweepDeps(cliPids: () => number[]): NiceSweepDeps {
  return { readTable: readNiceTable, cliPids, demote: (pid) => lowerPriority(pid), keep: new Set([process.pid]) };
}
