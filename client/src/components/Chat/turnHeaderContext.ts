/**
 * What the head of a turn says besides the actions (CHAT-USAB-01): who did it,
 * with which model, how long it took and how it ended. The bubble knows it; the
 * fold row that opens the turn reads it from here instead of through every
 * layer of `MessageContent`.
 */
import { createContext } from 'react';

export interface TurnHeaderInfo {
  /** Readable agent name, never the raw provider id. */
  agent?: string;
  /** Commercial model label, never the raw `claude-…` id. */
  model?: string;
  /** Wall-clock duration of the whole turn. */
  durationMs?: number;
  /** The turn ran on an API key billed per call: its cost is real money. */
  metered?: boolean;
  /** The turn took from a Claude account's week: only then a list price can be said as a share of it. */
  onPlan?: boolean;
  /** The turn ended in an error. */
  failed?: boolean;
}

export const TurnHeaderContext = createContext<TurnHeaderInfo | null>(null);

/** True inside the open «N actions» row of a turn: one flat list, no nested group (CHAT-USAB-13). */
export const FlatToolRowsContext = createContext(false);
