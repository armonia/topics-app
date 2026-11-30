/**
 * WHERE A HEAVY JOB RUNS when the primary is a server (MACHINE-19).
 *
 * A suite, a build or a headless browser launched from a chat goes to a free
 * node; with none it waits in the queue with the reason, and a primary already
 * above its own memory ceiling starts nothing. The rule follows the role of
 * primary, never the name of a machine: nodes come from the `machines` rows.
 */
import { effectiveSlots, type OverflowMachine } from "../services/dispatch-overflow";

export type HeavyKind = "suite" | "build" | "browser";

export interface HeavyPrimaryState {
  /** Memory the server and its children hold now, in MB. */
  usedMb: number;
  /** The server's own ceiling (separate from the CI's), in MB. */
  ceilingMb: number;
}

export type HeavyPlacement =
  | { where: "node"; machineId: string; machineName: string }
  | { where: "queue"; reason: string }
  | { where: "refused"; reason: string };

/**
 * `busy` is how many heavy jobs each machine already carries. A node takes a
 * job only while it is online and under its slots.
 */
export function placeHeavyJob(input: {
  kind: HeavyKind;
  primary: HeavyPrimaryState;
  machines: readonly OverflowMachine[];
  busy?: Readonly<Record<string, number>>;
}): HeavyPlacement {
  const { kind, primary, machines, busy = {} } = input;
  if (primary.ceilingMb > 0 && primary.usedMb >= primary.ceilingMb) {
    return {
      where: "refused",
      reason: `the primary is over its memory ceiling (${primary.usedMb} of ${primary.ceilingMb} MB): the ${kind} does not start here`,
    };
  }
  const free = machines.find((m) => m.kind === "node" && m.online && (busy[m.id] ?? 0) < effectiveSlots(m));
  if (free) return { where: "node", machineId: free.id, machineName: free.name };
  return { where: "queue", reason: `no free node for the ${kind}: it waits in the queue instead of loading the primary` };
}
