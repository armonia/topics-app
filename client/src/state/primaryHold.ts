/**
 * The pure half of the primary-hold banner: reading the `primary:hold` frame,
 * naming the nodes still missing, and turning the release answer into one
 * outcome the banner can show. Kept apart from the store so it is tested
 * without a socket, a fetch or React.
 */
import type { PrimaryHoldNode, PrimaryHoldStatus } from '../../../shared/primary-hold';

export type ReleaseOutcome = 'released' | 'notWaiting' | 'localOnly' | 'personOnly' | 'failed';

function readNodes(value: unknown): PrimaryHoldNode[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((node) => {
    const id = (node as { id?: unknown } | null)?.id;
    if (typeof id !== 'string') return [];
    const name = (node as { name?: unknown }).name;
    return [{ id, name: typeof name === 'string' ? name : '' }];
  });
}

/**
 * The hold carried by a `primary:hold` frame (or by the release answer), or
 * null when the payload is not one. The wire schema only guarantees `active`,
 * so the lists are read defensively: a missing list is empty, not a crash.
 */
export function readHold(value: unknown): PrimaryHoldStatus | null {
  const hold = value as Partial<Record<keyof PrimaryHoldStatus, unknown>> | null;
  if (!hold || typeof hold.active !== 'boolean') return null;
  const unconfirmed = readNodes(hold.unconfirmed);
  const [stoppedBy] = readNodes([hold.stoppedBy]);
  return {
    ...(unconfirmed.length > 0 && { unconfirmed }),
    ...(stoppedBy && { stoppedBy }),
    active: hold.active,
    epoch: typeof hold.epoch === 'number' ? hold.epoch : 0,
    confirmed: readNodes(hold.confirmed),
    missing: readNodes(hold.missing),
  };
}

/** "Mac mini, PC" from the missing nodes; a node without a name shows its id. */
export function missingNamesLine(hold: PrimaryHoldStatus): string {
  return namesLine(hold.missing);
}

export function namesLine(nodes: readonly PrimaryHoldNode[]): string {
  return nodes.map((node) => node.name.trim() || node.id).join(', ');
}

/**
 * What a POST to the release route meant. 409 `not_waiting` is not an error
 * for the person: the hold already ended on its own, so the banner just has to
 * re-read. 403 `local_session_required` is the phone asking for something only
 * the computer itself may do, 403 `person_only` a release nobody signed.
 */
export function releaseOutcome(status: number, body: unknown): ReleaseOutcome {
  const code = (body as { code?: unknown } | null)?.code;
  if (status >= 200 && status < 300 && (body as { ok?: unknown } | null)?.ok === true) return 'released';
  if (status === 409 && code === 'not_waiting') return 'notWaiting';
  if (status === 403 && code === 'local_session_required') return 'localOnly';
  if (status === 403 && code === 'person_only') return 'personOnly';
  return 'failed';
}
