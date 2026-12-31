/**
 * The boot wait of a primary back from being away (track T9 of
 * `openspec/changes/nodo-principale-a-mano`).
 *
 * A primary that boots at an epoch above 0 does not know whether a node
 * claimed the primary while it was off. It holds every write until EVERY node
 * it paired confirmed, at least once since the boot, that it still recognizes
 * this server as the primary at this epoch. One node is not enough: the node
 * that claimed the primary may be exactly the one that is unreachable, and a
 * node that never heard of the newer epoch confirms the old one in good faith.
 *
 * The confirmation travels in two response headers every `/api/nodes/*` answer
 * carries once it got past the epoch check (`nodeStateHeaders`), a 403 or a
 * 404 included: the epoch the node knows and the primary it recognizes. A node
 * that answers with a NEWER epoch refuses the call with `stale_primary_epoch`
 * instead, and `primary-replaced.ts` retires this server.
 *
 * There is no timer: holding is the safe side, one writer only. The way out is
 * by hand, from the interface or `bun run primary release`, and the hold is
 * visible while it lasts (`bootHoldStatus`, the `primary:hold` event).
 *
 * With the primary lease configured (track T22, MACHINE-26) the hold waits for
 * the lease instead of the nodes: nodes that sleep never answer, so waiting for
 * them would stop the board at every restart. The hold ends as soon as the
 * lease is renewed with `If-Match` (`startLeaseBootHold`); with the store
 * silent it stays, and the same way out by hand is the "write anyway".
 */
import type { PrimaryHoldNode, PrimaryHoldStatus } from "../../shared/primary-hold";
import {
  getPrimaryRole, holdInternalWritesUntilNodesAnswer, isBootHoldActive, releaseBootHold, type PrimaryRole,
} from "../../scripts/lib/db/primary-role";

/** Response header: the epoch the answering node knows. */
export const NODE_EPOCH_HEADER = "x-topics-epoch";
/** Response header: the machine id of the primary the answering node recognizes (absent when none was chosen). */
export const NODE_PRIMARY_HEADER = "x-topics-primary";

/** What a node says about itself in those two headers; null where a header is absent or unreadable. */
export interface NodeEpochState {
  epoch: number | null;
  primary: string | null;
}

/** The headers this server stamps on a node answer: its epoch and the primary it recognizes. */
export function nodeStateHeaders(role: Pick<PrimaryRole, "state"> | null = getPrimaryRole()): Record<string, string> {
  if (!role) return {};
  const { epoch, primaryMachineId } = role.state();
  return { [NODE_EPOCH_HEADER]: String(epoch), ...(primaryMachineId ? { [NODE_PRIMARY_HEADER]: primaryMachineId } : {}) };
}

/** The same response with those headers set; a response whose headers are immutable is copied. */
export function stampNodeState(res: Response, headers: Record<string, string>): Response {
  const entries = Object.entries(headers);
  if (entries.length === 0) return res;
  try {
    for (const [k, v] of entries) res.headers.set(k, v);
    return res;
  } catch {
    const copy = new Response(res.body, res);
    for (const [k, v] of entries) copy.headers.set(k, v);
    return copy;
  }
}

export function readNodeState(headers: Headers): NodeEpochState {
  const rawEpoch = headers.get(NODE_EPOCH_HEADER)?.trim();
  const rawPrimary = headers.get(NODE_PRIMARY_HEADER)?.trim();
  return {
    epoch: rawEpoch && /^\d+$/.test(rawEpoch) ? Number(rawEpoch) : null,
    primary: rawPrimary && rawPrimary.length <= 128 ? rawPrimary : null,
  };
}

/** A node confirms only when it knows exactly our epoch and names exactly our machine as the primary. */
export function nodeConfirms(state: NodeEpochState, ours: { epoch: number; machineId: string | null }): boolean {
  return state.epoch !== null && state.epoch === ours.epoch && ours.machineId !== null && state.primary === ours.machineId;
}

/**
 * The nodes the boot hold waits for: rows with a real address and a token, never this machine's own
 * row (it cannot confirm itself) and never a cloud row.
 */
export function pairedNodesForHold<T extends { id: string; baseUrl: string | null }>(
  list: T[], localId: string, tokenOf: (id: string) => string | null,
  isCloud: (baseUrl: string) => boolean = () => false,
): Array<T & { baseUrl: string }> {
  return list.filter((m): m is T & { baseUrl: string } =>
    m.id !== localId && !!m.baseUrl && !isCloud(m.baseUrl) && tokenOf(m.id) !== null);
}

/**
 * The decision, pure: release only when every expected node is among the confirmed ones.
 * With no node left to ask (all of them unpaired) there is nobody whose answer could change it.
 */
export function bootHoldDecision(expected: PrimaryHoldNode[], confirmed: ReadonlySet<string>): {
  release: boolean; confirmed: PrimaryHoldNode[]; missing: PrimaryHoldNode[];
} {
  const done = expected.filter((n) => confirmed.has(n.id));
  const missing = expected.filter((n) => !confirmed.has(n.id));
  return { release: missing.length === 0, confirmed: done, missing };
}

export interface BootHoldDeps {
  role: Pick<PrimaryRole, "state" | "epoch">;
  /** The nodes this server paired and holds a token for (no cloud row): the ones that must confirm. */
  pairedNodes: () => PrimaryHoldNode[];
  /** The paired node behind a URL, or null for any other URL. */
  nodeFor: (url: string) => PrimaryHoldNode | null;
  /** The hold started or ended: tell the interface. */
  onChange: (status: PrimaryHoldStatus) => void;
  log?: (line: string) => void;
  /** Told when a person ends the hold by hand (the lease turns it into its "write anyway"). */
  onReleasedByHand?: () => void;
}

let tracker: { deps: BootHoldDeps; confirmed: Set<string> } | null = null;

const toNode = (n: PrimaryHoldNode): PrimaryHoldNode => ({ id: n.id, name: n.name });

export function bootHoldStatus(): PrimaryHoldStatus {
  const active = isBootHoldActive();
  const epoch = tracker?.deps.role.epoch() ?? getPrimaryRole()?.epoch() ?? 0;
  if (!tracker) return { active, epoch, confirmed: [], missing: [] };
  const d = bootHoldDecision(tracker.deps.pairedNodes().map(toNode), tracker.confirmed);
  return { active, epoch, confirmed: d.confirmed, missing: active ? d.missing : [] };
}

/** Called once at boot when this server is the primary at an epoch above 0 and paired at least one node. */
export function startBootHold(deps: BootHoldDeps): void {
  tracker = { deps, confirmed: new Set() };
  holdInternalWritesUntilNodesAnswer();
  deps.onChange(bootHoldStatus());
}

function endBootHold(why: string): void {
  releaseBootHold();
  const log = tracker?.deps.log ?? ((line: string) => console.warn(line));
  log(`[primary] the wait for the nodes is over (${why}): this server writes as the primary`);
  tracker?.deps.onChange(bootHoldStatus());
}

/**
 * Every answer the node client receives from a `/api/nodes/*` URL, success or error, with its
 * headers. Confirmations add up across probe rounds; the last missing one releases the hold.
 */
export function noteNodeAnswer(url: string, headers: Headers): void {
  if (!tracker || !isBootHoldActive()) return;
  const node = tracker.deps.nodeFor(url);
  if (!node) return;
  const ours = tracker.deps.role.state();
  if (!nodeConfirms(readNodeState(headers), { epoch: ours.epoch, machineId: ours.primaryMachineId })) return;
  tracker.confirmed.add(node.id);
  if (bootHoldDecision(tracker.deps.pairedNodes().map(toNode), tracker.confirmed).release) endBootHold("every paired node confirmed");
}

/**
 * With the lease configured: hold every write until the lease is renewed, whatever the epoch and
 * whoever is paired. No node is awaited; `releaseBootHoldForLease` ends it.
 */
export function startLeaseBootHold(deps: Pick<BootHoldDeps, "role" | "onChange" | "log" | "onReleasedByHand">): void {
  startBootHold({ ...deps, pairedNodes: () => [], nodeFor: () => null });
}

/** The lease was renewed with `If-Match`: this server writes as the primary. */
export function releaseBootHoldForLease(): void {
  if (!isBootHoldActive()) return;
  endBootHold("the lease was renewed on the store");
}

/** The way out by hand (interface or `bun run primary release`). False when there was no hold. */
export function releaseBootHoldByHand(): boolean {
  if (!isBootHoldActive()) return false;
  tracker?.deps.onReleasedByHand?.();
  endBootHold("ended by hand");
  return true;
}

/** @internal Tests only: forget the tracker and the hold. */
export function resetBootHold(): void {
  tracker = null;
  releaseBootHold();
}
