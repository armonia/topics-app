/** The self-check of Topics as the server answers it and the pages of Agents read it. */
export interface Voice {
  id: "cards" | "seats" | "proofs";
  red: boolean;
  hoursLost: number;
  /** What was measured, in one line. */
  detail: string;
  /** The most likely cause, in one sentence; null while green. */
  cause: string | null;
}

/** No round yet, a round too old to trust, or a live one. */
export type RoundState = "waiting" | "stale" | "live";
