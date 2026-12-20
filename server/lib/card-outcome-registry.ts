/**
 * WHICH CARDS A CHAT WAS ALREADY TOLD ABOUT BY A CARD OUTCOME.
 *
 * A sub-agent that works a card ends with a result that reports that card, and
 * the board's own outcome for it arrives too: 114 cards of 140 came both ways,
 * two paid turns for one piece of news. The card-outcome wake notes here what it
 * queued per chat; the sub-agent wake asks before it wakes (`coversCard`).
 * The result still lands as a row: only the turn is saved.
 * Memory only, and bounded: a forgotten card costs one extra turn, never news.
 */
const TTL_MS = 60 * 60_000;
const CAP_PER_CHAT = 200;

const seen = new Map<string, Map<string, number>>();

export function noteCardOutcomeQueued(sessionKey: string, cardId: string, at = Date.now()): void {
  let cards = seen.get(sessionKey);
  if (!cards) seen.set(sessionKey, (cards = new Map()));
  cards.delete(cardId);
  cards.set(cardId, at);
  while (cards.size > CAP_PER_CHAT) cards.delete(cards.keys().next().value as string);
}

/** The text names a card (full id, or the 8-character short id) the chat has an outcome for. */
export function textNamesNotedCard(sessionKey: string, text: string, now = Date.now()): boolean {
  const cards = seen.get(sessionKey);
  if (!cards) return false;
  for (const [id, at] of cards) {
    if (now - at > TTL_MS) { cards.delete(id); continue; }
    if (text.includes(id) || (id.length > 8 && text.includes(id.slice(0, 8)))) return true;
  }
  return false;
}

/** @internal Test seam. */
export function _resetCardOutcomeRegistry(): void { seen.clear(); }
