/**
 * The cards of a list by id, built once per list. Every board badge and the
 * inbox look titles up in the same feed, and each used to build its own map on
 * every frame. The feed is replaced, never mutated, so its identity is the key,
 * and a WeakMap drops the index together with the list.
 */
const indexes = new WeakMap<readonly { id: string }[], ReadonlyMap<string, { id: string }>>();

export function cardsById<T extends { id: string }>(cards: readonly T[]): ReadonlyMap<string, T> {
  let index = indexes.get(cards);
  if (!index) {
    index = new Map(cards.map((c) => [c.id, c]));
    indexes.set(cards, index);
  }
  return index as ReadonlyMap<string, T>;
}
