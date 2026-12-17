/**
 * The host's instance of the card meter (`card-live-weight.ts`): the kernel's
 * readers, the fleet probe's process table, and the dispatcher's cards.
 *
 * Sampled on the dispatcher's poll (every 10 s, `server/boot/governor.ts`),
 * right after the poll refreshed the fleet reading, so the table is the one
 * the admission decides on and no `ps` is added. With no card in flight the
 * sample is skipped: an idle board costs nothing.
 */
import { createCardLiveWeightMeter, type CardLiveReading, type LiveCard, type LiveWeightTotals, type SamplerCost } from "./card-live-weight";
import { lastFleetTable, procCwd, resolveFleetRoots } from "./fleet-usage";
import { procDiskIo } from "./proc-disk-io";
import { machineCores } from "./machine-cores";
import { getTopicWorkspaceForSession } from "./agent-workspace";

const meter = createCardLiveWeightMeter({ cwdOf: procCwd, diskIo: procDiskIo, cores: machineCores });

/** One sample over the cards in flight (`busyTurns`), from the last fleet table. Returns false when nothing was read. */
export function sampleCardLiveWeights(turns: readonly { taskId: string; sessionKey: string }[]): boolean {
  const table = lastFleetTable();
  if (!table || table.rows.length === 0) return false;
  if (turns.length === 0 && meter.readings().length === 0) return false;
  const cards: LiveCard[] = turns.map((t) => {
    let cwd: string | null = null;
    try { cwd = t.sessionKey ? getTopicWorkspaceForSession(t.sessionKey) : null; } catch { cwd = null; }
    return { taskId: t.taskId, cwd };
  });
  const roots = resolveFleetRoots(table.rows, process.pid).map((r) => r.pid);
  meter.sample(table.rows, roots, cards);
  noteRest();
  return true;
}

/** The card's last live reading, or null. */
export function cardLiveWeight(taskId: string): CardLiveReading | null {
  return meter.reading(taskId);
}

/** Everything the board shows: one reading per card, the totals and what the measuring cost. */
export interface LiveWeightsSnapshot {
  cards: CardLiveReading[];
  totals: LiveWeightTotals;
  cost: SamplerCost;
}

export function liveWeightsSnapshot(): LiveWeightsSnapshot {
  return { cards: meter.readings(), totals: meter.totals(), cost: meter.cost() };
}

/**
 * WHAT A CARD WEIGHS AT REST, measured: each card's LOWEST reading in its
 * flight (the agent and nothing it launched), the median over the cards in
 * flight and the last ones that left. It is the light ceiling of the
 * heavy-check lane (`server/services/heavy-check-lane.ts`): a check that holds
 * no more than this is not a burst. Null until a card has been read.
 */
const REST_KEPT = 9;
const restOfLeft: number[] = [];
const restInFlight = new Map<string, number>();

function noteRest(): void {
  const live = new Set<string>();
  for (const r of meter.readings()) {
    live.add(r.taskId);
    if (r.memGB <= 0) continue;
    const seen = restInFlight.get(r.taskId);
    restInFlight.set(r.taskId, seen == null ? r.memGB : Math.min(seen, r.memGB));
  }
  for (const [id, gb] of [...restInFlight]) {
    if (live.has(id)) continue;
    restInFlight.delete(id);
    restOfLeft.push(gb);
    if (restOfLeft.length > REST_KEPT) restOfLeft.splice(0, restOfLeft.length - REST_KEPT);
  }
}

export function restingCardGB(): number | null {
  const all = [...restOfLeft, ...restInFlight.values()].sort((a, b) => a - b);
  if (!all.length) return null;
  const mid = Math.floor(all.length / 2);
  return all.length % 2 ? all[mid]! : (all[mid - 1]! + all[mid]!) / 2;
}
