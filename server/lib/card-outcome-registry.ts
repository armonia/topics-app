/**
 * WHICH CARDS A CHAT IS ABOUT TO BE TOLD ABOUT BY A CARD OUTCOME.
 *
 * A sub-agent that works a card ends with a result that reports that card, and
 * the board's own outcome for it arrives too: 114 cards of 140 came both ways,
 * two paid turns for one piece of news. The card-outcome wake notes here what it
 * holds for a real wake per chat; the sub-agent wake asks before it wakes
 * (`textNamesNotedCard`). The result still lands as a row: only the turn is saved.
 *
 * The cover is the SAME news only: an outcome still waiting for its wake (never
 * longer than `maxPendingMs`, the calm cap), or one delivered a moment ago
 * (`deliveredGraceMs`, the quiet window). Parked by the pause or dropped, an
 * outcome is forgotten. After that a result naming the card is news again.
 * Memory only, and bounded: a forgotten card costs one extra turn, never news.
 */
const CAP_PER_CHAT = 200;

interface Note { queuedAt: number; deliveredAt: number | null }

const seen = new Map<string, Map<string, Note>>();

export interface CoverWindows {
  /** An outcome still waiting for its wake covers for this long after it was queued. */
  maxPendingMs: number;
  /** A delivered outcome covers for this long after the turn started. */
  deliveredGraceMs: number;
}

/** An outcome of the card is held for a real wake of this chat. */
export function noteCardOutcomeQueued(sessionKey: string, cardId: string, at = Date.now()): void {
  let cards = seen.get(sessionKey);
  if (!cards) seen.set(sessionKey, (cards = new Map()));
  const prev = cards.get(cardId);
  cards.delete(cardId);
  // A second outcome of the card while the first still waits keeps the older time:
  // the cover must not outlive the cap of the wake that carries both.
  cards.set(cardId, { queuedAt: prev && prev.deliveredAt === null ? prev.queuedAt : at, deliveredAt: null });
  while (cards.size > CAP_PER_CHAT) cards.delete(cards.keys().next().value as string);
}

/** The outcome went out in a turn: it covers only a short grace from now. */
export function noteCardOutcomeDelivered(sessionKey: string, cardId: string, at = Date.now()): void {
  const note = seen.get(sessionKey)?.get(cardId);
  if (note) note.deliveredAt = at;
}

/** The outcome was parked or dropped: it will not wake the chat, so it covers nothing. */
export function forgetCardOutcome(sessionKey: string, cardId: string): void {
  seen.get(sessionKey)?.delete(cardId);
}

/** The text names a card (full id, or the 8-character short id) whose outcome covers it. */
export function textNamesNotedCard(sessionKey: string, text: string, w: CoverWindows, now = Date.now()): boolean {
  const cards = seen.get(sessionKey);
  if (!cards) return false;
  for (const [id, note] of cards) {
    const expired = note.deliveredAt !== null
      ? now - note.deliveredAt > w.deliveredGraceMs
      : now - note.queuedAt > w.maxPendingMs;
    if (expired) { cards.delete(id); continue; }
    if (text.includes(id) || (id.length > 8 && text.includes(id.slice(0, 8)))) return true;
  }
  return false;
}

/**
 * CARDS STILL OPEN THAT WILL REPORT BACK. A chat that opened a card and now only
 * waits for its outcome is not idle: the card-outcome wake will start its next
 * turn. Without this the goal loop nudged it every few minutes (14 wasted turns
 * on one chat, ~30% of its cost). Memory only; an entry older than `OPEN_TTL_MS`
 * stops counting, so a card that never reports cannot hold the goal for ever
 * (the goal's own check-in still runs, as for any background work).
 */
const OPEN_TTL_MS = 24 * 60 * 60 * 1000;
const open = new Map<string, Map<string, number>>();

/** The chat opened this card and its outcome is still to come. */
export function noteCardOpen(sessionKey: string, cardId: string, at = Date.now()): void {
  let cards = open.get(sessionKey);
  if (!cards) open.set(sessionKey, (cards = new Map()));
  cards.set(cardId, at);
  while (cards.size > CAP_PER_CHAT) cards.delete(cards.keys().next().value as string);
}

/** The card reached an outcome (the queued note takes over) or left the board. */
export function noteCardClosed(sessionKey: string, cardId: string): void {
  open.get(sessionKey)?.delete(cardId);
}

/** A card of this chat is still open, or its outcome waits for its wake: the chat will be woken. */
export function sessionAwaitsCardOutcome(sessionKey: string, now = Date.now()): boolean {
  const cards = open.get(sessionKey);
  if (cards) {
    for (const [id, at] of cards) {
      if (now - at > OPEN_TTL_MS) cards.delete(id);
      else return true;
    }
  }
  for (const note of seen.get(sessionKey)?.values() ?? []) if (note.deliveredAt === null) return true;
  return false;
}

/** @internal Test seam. */
export function _resetCardOutcomeRegistry(): void { seen.clear(); open.clear(); }
