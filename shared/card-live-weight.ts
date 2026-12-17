/** The live weight of the cards in flight, as `/api/usage/live-weights` serves it (`server/lib/card-live-weight.ts`). */

/** What a card weighs now and the most it weighed in its life. `null` = not measured, never zero. */
export interface CardLiveWeight {
  taskId: string;
  memMB: number;
  peakMB: number;
  cpuPct: number | null;
  peakCpuPct: number | null;
  /** Bytes per second read plus written by its processes since the previous reading. */
  diskBytesPerSec: number | null;
  peakDiskBytesPerSec: number | null;
  samples: number;
  /** Epoch ms of the last reading. */
  at: number;
}

/** What measuring costs the server, over the readings kept. */
export interface SamplingCost {
  samples: number;
  /** Mean CPU time of one reading, in ms (the server's own CPU, user plus system). */
  cpuMsPerSample: number | null;
  /** That CPU over the interval between readings, as % of ONE core. */
  coreSharePct: number | null;
  /** The same, as % of the whole machine (all cores). */
  machinePct: number | null;
}

/** GET /api/dispatch/live-weights: every card measured on the last beat, and what measuring costs. */
export interface CardLiveWeightsAnswer {
  cards: CardLiveWeight[];
  cost: SamplingCost;
  /** The sampling interval, in ms (the dispatcher's beat). */
  intervalMs: number;
}
