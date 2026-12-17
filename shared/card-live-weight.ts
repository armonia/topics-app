/** What one card holds on this machine right now, measured (not priced). */
export interface CardLiveWeight {
  taskId: string;
  /** Resident footprint of the card's process tree now, in MB. */
  memMB: number;
  /** Highest footprint seen on this card, in MB. */
  peakMB: number;
}

/** The capacity reading as it travels: the live weight of each measured card. */
export interface WithCardWeights {
  cardWeights?: CardLiveWeight[];
}
