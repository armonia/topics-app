/** What one card holds on this machine right now, measured (not priced). */
export interface CardLiveWeight {
  taskId: string;
  /** Resident footprint of the card's process tree now, in MB. */
  memMB: number;
  /** Highest footprint seen on this card, in MB. */
  peakMB: number;
  /** CPU of the tree in percent of one core, or null/absent when not measured (never zero for "unknown"). */
  cpuPct?: number | null;
  diskReadKBs?: number | null;
  diskWriteKBs?: number | null;
}

/** Checks waiting for a place and running, with the memory the waiting ones would take. */
export interface CheckQueueWeight {
  waiting: number;
  running: number;
  waitingMemMB: number;
}

/** The capacity reading as it travels: the live weight of each measured card. */
export interface WithCardWeights {
  cardWeights?: CardLiveWeight[];
  checkQueue?: CheckQueueWeight;
  /** What the per-card sampler itself spends per sample, in ms. */
  samplerCostMs?: number;
  /** Machine-wide network rate in KB/s (the kernel has no per-process counter), null when not measured. */
  netKBs?: { rxKBs: number; txKBs: number } | null;
}
