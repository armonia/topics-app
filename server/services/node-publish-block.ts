/**
 * A machine that returned a card without its branch (the push to the repository failed,
 * a 403 on GitHub, a session that ended on an error) cannot publish for THAT repository:
 * it is kept out of the choice for the same project until the block expires, and the next
 * card of the project goes elsewhere. The expiry is the light re-check: after it the machine
 * is a choice again, and one more failed card blocks it for another round.
 * Card b9ad8ee1.
 *
 * @covers KANBAN-NODE-PUBLISH-BLOCK-01
 */
export const PUBLISH_BLOCK_MS = 60 * 60_000;

export interface PublishBlocks {
  block(machineId: string, projectId: string, now: number, ttlMs?: number): void;
  isBlocked(machineId: string, projectId: string, now: number): boolean;
}

/** One per dispatcher: a block never leaks between dispatchers (or test runs). */
export function createPublishBlocks(): PublishBlocks {
  const blocks = new Map<string, number>();
  const keyOf = (machineId: string, projectId: string) => `${machineId}\u0000${projectId}`;
  return {
    block(machineId, projectId, now, ttlMs = PUBLISH_BLOCK_MS) { blocks.set(keyOf(machineId, projectId), now + ttlMs); },
    isBlocked(machineId, projectId, now) {
      const until = blocks.get(keyOf(machineId, projectId));
      if (until === undefined) return false;
      if (until <= now) { blocks.delete(keyOf(machineId, projectId)); return false; }
      return true;
    },
  };
}
