import type { AppContext } from "../types";

/**
 * A card another machine's row owns AND that row answers at an address: the same two conditions
 * `isRemoteTask` applies (task-dispatcher.ts). A row with no `base_url` is a STALE LOCAL row of THIS
 * Mac (one per hostname, agent-census.ts), not a node: treating it as one sent the card to `todo` with
 * FRESH_SESSION_NOTE while `launchOnNode` later bounced it back with "no known address", after the
 * route had already answered `queued`. A card with no `assignedTopicId` covers that case anyway.
 */
export function isNodeCard(machineStore: AppContext["machineStore"], card: { machineId?: string | null }): boolean {
  if (!card.machineId) return false;
  try {
    const localId = machineStore?.upsertLocal().id ?? null;
    if (localId === null || card.machineId === localId) return false;
    return !!machineStore?.get(card.machineId)?.baseUrl;
  } catch { return false; }
}
