/** The live weight of the cards in flight, as `/api/usage/live-weights` serves it (`server/lib/card-live-weight.ts`). */

/** The one unit base of every card weight: a GB is 1024 MB, from the kernel's KB to the chip. */
export const MB_PER_GB = 1024;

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
  /** The part of `memMB` held by the card's pre-review check tree while one runs, in MB: detail, never to be added to it. */
  checkMB?: number;
  checkPeakMB?: number;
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

/** What one card's check tree holds on this machine right now, as the capacity reading carries it. */
export interface CardMemWeight {
  taskId: string;
  /** Resident footprint of the card's process tree now, in MB. */
  memMB: number;
  /** Highest footprint seen on this card, in MB. */
  peakMB: number;
}

/** Checks waiting for a place and running, with the memory the waiting ones would take. */
export interface CheckQueueWeight {
  waiting: number;
  running: number;
  waitingMemMB: number;
}

/** The capacity reading as it travels: the memory of each measured card, and the check queue. */
export interface WithCardWeights {
  checkQueue?: CheckQueueWeight;
  cardWeights?: CardMemWeight[];
}
