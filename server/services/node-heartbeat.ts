/**
 * node-heartbeat.ts — the life signal of a node paired over the network.
 *
 * The local machine writes its own heartbeat and the cloud row is refreshed by the ticker
 * because it exists only where its credentials do. A paired node (the PC behind the ssh
 * tunnel) is neither: it is a server that gets ASKED and never calls. Nobody refreshed its
 * row, so five minutes after the pairing `markStaleOffline` turned it «offline» for good and
 * the device list hid a PC that was up and answering (26/10).
 *
 * The probe asks what the lane already asks: `GET /api/nodes/runs/<id>` with the node's own
 * token. The node authenticates before it looks for the run, so a `not_found` answer proves
 * three things at once, the tunnel carries, the node is up and it still accepts this device,
 * without a run to look at and without a new route (a node built before this change answers
 * it as well). Anything else (refused, timed out, 401/403, 5xx) leaves the row alone and the
 * normal sweep takes it offline after five minutes.
 *
 * It goes through the plain client, NOT through the lane's node-run hook: a probe that woke a
 * sleeping PC every 30 seconds would keep it awake for ever.
 */
import type { Machine } from "../../shared/types";
import type { MachineWorktreeReport } from "../../shared/worktree-summary";
import { isNodeError, type NodeClient } from "./node-client";
import type { MachineCapabilities } from "./machine-capabilities";

/** A run id no node has: the answer we want to this probe is «not found». */
export const PROBE_RUN_ID = "heartbeat-probe";

export interface NodeProbeDeps {
  /** Every machine row; the probe picks the paired nodes itself. */
  list: () => Machine[];
  client: Pick<NodeClient, "readRun"> & Partial<Pick<NodeClient, "readVersion" | "codingModels" | "codingRuntimes" | "capabilities" | "worktreeSummary">>;
  /** The device token of a node, `null` when this server holds none. */
  tokenOf: (machineId: string) => string | null;
  /** Gives a node's row the name the node reports for itself; see `MachineStore.setNodeHostname`. */
  renameHost?: (machineId: string, hostname: string) => Machine | null;
  /** Writes the heartbeat of a node (the row, nothing else) and returns it; `null` when the row is gone. */
  touch: (machineId: string) => Machine | null;
  /**
   * A node answered and its row was refreshed: tell the people looking at the list. Every time, not
   * only on a comeback: the sweep of the same tick may have flipped the row offline after the probe
   * read it, and an announcement decided from that older read would leave the screen saying offline.
   */
  onRefreshed: (machine: Machine) => void;
  isCloud: (baseUrl: string | null) => boolean;
  /** Stores what the node reported about itself (version, models); the probe reads both best-effort. */
  recordReported?: (machineId: string, input: { version?: string | null; models?: string[] | null; runtimes?: string[] | null; freeMemoryMb?: number | null; freeDiskGb?: number | null; cpuBusyPercent?: number | null; resourceReport?: boolean; capabilities?: MachineCapabilities | null }) => Machine | null;
  /**
   * Stores the node's worktree summary (T12). A node whose version does not declare
   * `worktreeStandard` is recorded as unsupported and never asked; one whose version could
   * not be read is left as it was.
   */
  recordWorktreeReport?: (machineId: string, report: MachineWorktreeReport) => void;
  log?: (message: string, err?: unknown) => void;
}

/**
 * One probe of every paired node, all at once. Resolves when the last one has answered or failed,
 * with how many nodes gave the expected answer. Whether a node also confirmed this server as the
 * primary at its epoch is read from the answer's headers by the node client (`primary-boot-hold.ts`).
 */
async function probeOnce(deps: NodeProbeDeps): Promise<number> {
  let answered = 0;
  const nodes = deps.list().filter((m): m is Machine & { baseUrl: string } => !!m.baseUrl && !deps.isCloud(m.baseUrl));
  await Promise.all(nodes.map(async (node) => {
    const token = deps.tokenOf(node.id);
    if (!token) return;
    try {
      await deps.client.readRun({ baseUrl: node.baseUrl, token, runId: PROBE_RUN_ID });
    } catch (err) {
      if (!(isNodeError(err) && err.reason === "not_found")) return;
    }
    answered += 1;
    try {
      let row = deps.touch(node.id);
      // A node built before these routes answers neither: the row then keeps «unknown», never a guess.
      if (row && deps.recordReported) {
        const [version, models, runtimes, capabilities] = await Promise.all([
          deps.client.readVersion?.({ baseUrl: node.baseUrl, token }).catch(() => null),
          deps.client.codingModels?.({ baseUrl: node.baseUrl, token }).catch(() => null),
          deps.client.codingRuntimes?.({ baseUrl: node.baseUrl, token }).catch(() => null),
          deps.client.capabilities?.({ baseUrl: node.baseUrl, token }).catch(() => null),
        ]);
        // Always record: a failed read clears the old RAM figure instead of leaving a stale one.
        row = deps.recordReported(node.id, { version: version?.version ?? null, models, runtimes, freeMemoryMb: version?.freeMemoryMb ?? null, freeDiskGb: version?.freeDiskGb ?? null, cpuBusyPercent: version?.cpuBusyPercent ?? null, ...(version ? { resourceReport: version.resourceReport === true } : {}), capabilities: capabilities ?? null }) ?? row;
        // Only a row still keyed by its URL host (the tunnel address) is renamed; a real name stays.
        if (version?.hostname && deps.renameHost && version.hostname !== node.hostname && node.hostname === urlHost(node.baseUrl)) {
          row = deps.renameHost(node.id, version.hostname) ?? row;
        }
        if (version) await reportWorktrees(deps, node, token, version.worktreeStandard);
      }
      if (row) deps.onRefreshed(row);
    } catch (err) {
      deps.log?.(`nodo: battito di ${node.name} non scritto`, err);
    }
  }));
  return answered;
}

function urlHost(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return "";
  }
}

/** The node's worktree summary into its row; a node without the routes is skipped without a call. */
async function reportWorktrees(
  deps: NodeProbeDeps,
  node: Machine & { baseUrl: string },
  token: string,
  supported: boolean,
): Promise<void> {
  if (!deps.recordWorktreeReport) return;
  if (!supported || !deps.client.worktreeSummary) {
    deps.recordWorktreeReport(node.id, { supported: false, summary: null });
    return;
  }
  // The node answers its last measure at once; null until its first one, and then nothing is overwritten.
  const report = await deps.client.worktreeSummary({ baseUrl: node.baseUrl, token }).catch(() => null);
  if (report?.summary) deps.recordWorktreeReport(node.id, { supported: true, summary: report.summary });
}

/**
 * The function the 30-second ticker calls. Rounds never overlap: a tunnel that hangs holds one
 * round, it does not pile one more on top of it every 30 seconds. The promise settles when the
 * round it started (or the one already running) ends, so the boot can wait on the first one.
 */
export function createNodeProbe(deps: NodeProbeDeps): () => Promise<number> {
  let round: Promise<number> | null = null;
  return () => {
    round ??= probeOnce(deps)
      .catch((err) => { deps.log?.("nodo: sonda dei nodi fallita", err); return 0; })
      .finally(() => { round = null; });
    return round;
  };
}
