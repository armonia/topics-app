/**
 * THE LIVE WEIGHT OF THE CARDS IN FLIGHT, as the board reads it.
 *
 * Kept out of `board-contract.ts` (at its size ceiling) and merged into its two
 * interfaces by declaration merging: `DispatchCapacity.liveWeights` and
 * `CheckRun.ranOn` are fields of those types wherever `shared/board` is imported.
 * See `server/lib/card-live-weight.ts` and `server/services/heavy-check-lane.ts`.
 */

/** One card's live weight: what its processes hold and burn now. `null` = NOT MEASURED, never zero. */
export interface CardLiveWeightRow {
  taskId: string;
  memGB: number;
  peakMemGB: number;
  /** Percent of the whole machine (0-100). */
  cpuPct: number | null;
  diskReadBps: number | null;
  diskWriteBps: number | null;
  /** Never measured per process (no per-pid counter on macOS without a spawn): always null. */
  netBps: null;
  processCount: number;
  at: number;
  /** Two cards share the folder: their processes were split evenly. */
  ambiguous?: true;
}

export interface LiveWeightsReading {
  cards: CardLiveWeightRow[];
  totals: { cards: number; memGB: number; cpuPct: number | null; diskReadBps: number | null; diskWriteBps: number | null };
  /** The meter's own cost: `percentOfOneCore` is its time over the span, on one core. */
  cost: { samples: number; busyMs: number; spanMs: number; percentOfOneCore: number | null; maxSampleMs: number };
}

declare module "./board-contract" {
  interface DispatchCapacity {
    /**
     * THE LIVE WEIGHT OF EVERY LOCAL CARD IN FLIGHT, the sum, and what measuring
     * it cost. Absent = an older server, or no dispatcher.
     */
    liveWeights?: LiveWeightsReading;
  }
  interface CheckRun {
    /** Where a heavy check ran when not on this machine: the off-machine runner's id. Absent = here. */
    ranOn?: string;
  }
}
