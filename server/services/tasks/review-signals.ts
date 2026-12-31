/**
 * WHAT ONLY THE RUNNING PROCESS KNOWS ABOUT A CARD IN REVIEW: an open turn, a queued measure, the commit the
 * automatic land was offered, a red main. No row holds these, so the land routes register them here and the card
 * mapper reads them (`review-facts.ts`).
 *
 * Kept per database, not in one global: two task services over two databases never see each other's signals.
 * With nobody registered every answer is «no», the same rule `ReviewFacts` has for an absent fact.
 */
import type { Database } from "bun:sqlite";

/** What a signal is asked about: the card's delivery and what its bar said. */
export interface ReviewedCard {
  id: string;
  projectId: string;
  deliveryBranch: string | null;
  deliveryCommit: string | null;
  checksState: "running" | "pass" | "fail" | "unknown" | null;
  checksCommit: string | null;
  humanAsk: string | null;
  /** Tells a node's mirror apart: the node never queues a bar on it. */
  claudeTaskId: string | null;
}

export interface ReviewSignals {
  /** Is a turn open in this chat session? */
  sessionLive(sessionKey: string): boolean;
  /** Is a measure of the card's delivery waiting for a slot, or running before its row says so? */
  checksQueued(card: ReviewedCard): boolean;
  /** Was the delivered commit offered to the automatic land, with no land of it open any more? It is not offered again. */
  landFell(card: ReviewedCard): boolean;
  /** Was main red the last time this process read its CI? */
  mainRed(projectId: string): boolean;
}

const registered = new WeakMap<Database, ReviewSignals>();

export function registerReviewSignals(db: Database, signals: ReviewSignals): void {
  registered.set(db, signals);
}

export const reviewSignalsOf = (db: Database): ReviewSignals | undefined => registered.get(db);
