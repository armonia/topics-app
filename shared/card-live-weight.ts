/** What one card holds on this machine right now, measured (not priced). */
export interface CardLiveWeight {
  taskId: string;
  /** Resident footprint of the card's process tree now, in MB. */
  memMB: number;
  /** Highest footprint seen on this card, in MB. */
  peakMB: number;
}

/** One process of a card's tree, the heaviest first. */
export interface CardProcess {
  pid: number;
  name: string | null;
  memMB: number;
}

/**
 * Everything a card's processes use, from ONE machine-wide sample: every process
 * whose working directory is inside the card's worktree, plus its descendants.
 * The card does not need a check running to have a tree: an agent's turn host,
 * a preview server, a background command all stand in the worktree.
 */
export interface CardResources {
  taskId: string;
  procs: number;
  memMB: number;
  /** CPU used since the previous sample, percent of ONE core (200 = two cores busy). */
  cpuPct: number;
  /** Bytes per second to and from storage since the previous sample, KB/s. */
  diskReadKBs: number;
  diskWriteKBs: number;
  /** Up to five processes, heaviest first. */
  top: CardProcess[];
}

/** What the sampler itself costs, measured on every sample and declared on the board. */
export interface ResourceSamplerCost {
  /** One sample every this many ms. */
  everyMs: number;
  /** Wall time of the last sample and the median of the recent ones, ms. */
  lastMs: number;
  p50Ms: number;
  /** p50Ms / everyMs, as a percent of one core. */
  cpuSharePct: number;
  /** Processes read in the last sample (one kernel reading each). */
  pidsRead: number;
  platform: "linux" | "darwin" | "none";
}

export interface CardResourcesReading {
  at: number;
  cards: CardResources[];
  /** The machine's network, every interface but loopback: no kernel splits it per process, so it is never per card. */
  net: { rxKBs: number; txKBs: number } | null;
  cost: ResourceSamplerCost;
}

/** One heavy check of a card, waiting, running here or handed to CI. */
export interface HeavyCheckEntry {
  taskId: string;
  name: string;
  /** `local`: running on this machine now; `offloaded`: its verdict is read from CI, nothing runs here. */
  where: "local" | "offloaded";
  /** The tree of a local run now, MB (null while unsampled or offloaded). */
  memMB: number | null;
  /** The check's measured median peak, MB, when it has one: why it went where it went. */
  p50PeakMB: number | null;
}

/** The test queue as the board shows it. */
export interface HeavyCheckQueueView {
  entries: HeavyCheckEntry[];
  /** Sum of the local trees now, MB: what the test queue costs this machine. */
  localMB: number;
  /** A heavy check stays here only when its measured median peak is below this, MB. */
  localMaxMB: number;
}

/** The capacity reading as it travels: the live weight of each measured card. */
export interface WithCardWeights {
  cardWeights?: CardLiveWeight[];
  cardResources?: CardResourcesReading | null;
  heavyCheckQueue?: HeavyCheckQueueView;
}
