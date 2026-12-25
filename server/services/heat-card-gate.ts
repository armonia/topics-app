/**
 * HOW LONG A CARD WAITS FOR A HOT COMPUTER. The heat ladder has no end of its
 * own: a computer that never cools would hold the board for ever. Past half an
 * hour, the same patience as the delivery proofs, a card goes anyway, one at a
 * time: the next one waits until that one stops running.
 */
export const HEAT_CARD_WAIT_MS = 30 * 60_000;

export function createHeatCardGate(deps: { now: () => number; running: (taskId: string) => boolean }) {
  const since = new Map<string, number>();
  /** Told to start by a person («Resume now»): as many as they ask. */
  const asked = new Set<string>();
  let forced: string | null = null;
  return {
    /** Starts the card's wait, if it has not started. */
    note(taskId: string): void {
      if (!since.has(taskId)) since.set(taskId, deps.now());
    },
    /** For a card the heat holds now: true when it goes anyway. */
    passes(taskId: string): boolean {
      if (asked.has(taskId) || forced === taskId) return true;
      this.note(taskId);
      if (deps.now() - since.get(taskId)! < HEAT_CARD_WAIT_MS) return false;
      if (forced !== null && deps.running(forced)) return false;
      forced = taskId;
      return true;
    },
    /** Whether the card was let through, without asking for it. */
    has: (taskId: string): boolean => asked.has(taskId) || forced === taskId,
    allow: (taskId: string): void => { asked.add(taskId); },
    revoke: (taskId: string): void => { asked.delete(taskId); },
    /** The computer cooled: the next wait starts from zero. */
    cooled(): void {
      since.clear();
      forced = null;
    },
  };
}
