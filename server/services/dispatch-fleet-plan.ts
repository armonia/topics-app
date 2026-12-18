/**
 * dispatch-fleet-plan.ts: what a card is expected to weigh, and when a queued card moves.
 *
 * Cards are admitted on their PREDICTED weight, not on equal seats: a card
 * that runs on the native engine costs a fraction of a CLI card with its
 * gates, and a heavy card costs more. The prediction is the card's own
 * measured peak when one is kept (`card-memory-peaks.ts`), else the price of
 * its kind of work. This is the requests model of Borg and Kubernetes (a
 * card reserves its predicted memory, the machine's budget is the limit) with
 * fractional resources as in Ray (a light card is a fraction of a heavy one).
 *
 * The dispatcher reads it in three places: `effectiveSlots` prices a node's
 * free memory at the card being placed, `stealQueued` and the node poll move a
 * card the dispatcher placed (never one a person pinned) after `STEAL_AFTER_MS`,
 * and the tick already serves higher board priority first.
 */

/** The kind of work a card does, which prices it until it has a measured peak. */
export type CardWorkKind = "native" | "cli" | "heavy";

/**
 * The price of each kind, in MB. CLI: the measured p90 of a card's check tree
 * (4.0 GB on 22 rounds, `card-live-weight` proposal). Native: the agent lives
 * in the server process, so what remains is its tool calls, a fraction of a
 * gate run. Heavy: a card that takes the machine for builds or suites.
 */
export const WORK_KIND_MB: Readonly<Record<CardWorkKind, number>> = { native: 1024, cli: 4096, heavy: 6144 };

/**
 * How long a card the dispatcher placed waits on a machine with no room before
 * it may move: a node between two readings counts as full for a minute, and a
 * card must not bounce on that.
 */
export const STEAL_AFTER_MS = 10 * 60_000;

/** How long a card that left a machine stays away from it, so two machines do not trade it. */
export const STEAL_SKIP_MS = 30 * 60_000;

/** Under this, a measured peak is noise (a card read at rest) and the kind price stands. */
export const MIN_MEASURED_MB = 64;

/** The predicted memory of a card, in MB: its measured peak when kept, else the price of its kind. */
export function predictCardMb(card: { kind: CardWorkKind; measuredPeakMb?: number | null }): number {
  const measured = card.measuredPeakMb ?? null;
  if (measured !== null && Number.isFinite(measured) && measured >= MIN_MEASURED_MB) return Math.ceil(measured);
  return WORK_KIND_MB[card.kind];
}

/** The kind of a board card, from the fields the dispatcher already holds. */
export function workKindOf(card: { dispatchWeight?: string | null; nativeEngine?: boolean }): CardWorkKind {
  if (card.dispatchWeight === "heavy") return "heavy";
  return card.nativeEngine ? "native" : "cli";
}
