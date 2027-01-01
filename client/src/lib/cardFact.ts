/**
 * A card as a fact of the one table (`rowState`), and what it waits for in
 * words: the card on its board and its row under a chat read both from here.
 */
import './chatWorkWords';
import type { useT } from '../hooks/useT';
import { blockedByChip, type BoardTask } from './board';
import { cardStanding } from './boardTabCounts';
import { cardWaitLine } from './card-chain';
import type { RowState } from './rowState';

type Tr = ReturnType<typeof useT>;

/** The cards still open that come before this one. */
const openBefore = (t: BoardTask): string[] => (t.blockers ?? []).filter((b) => b.status !== 'done' && !b.archived).map((b) => b.text);

/** What a still card waits for that is not the person: a card before it, an hour, a check, a place. Null for none. */
export function cardWaits(t: BoardTask, tr: Tr, locale: string): string | null {
  if (t.status === 'done' || t.archived) return null;
  const before = openBefore(t);
  if (before.length > 0) return tr('chat.standing.waitsFor', { what: before.join(', ') });
  const one = blockedByChip(t, tr);
  if (one) return t.blockedBy ? tr('chat.standing.waitsFor', { what: t.blockedBy.text }) : one.label;
  const on = t.waitsOn;
  if (on && on.kind !== 'person' && !(on.kind === 'work' && t.dispatchState !== 'queued')) {
    const line = cardWaitLine(on, tr, locale);
    return line.charAt(0).toLocaleUpperCase(locale) + line.slice(1);
  }
  if (t.dispatchState === 'queued') return tr('board.chain.waits.place');
  if (cardStanding(t) !== 'pending') return null;
  return tr(t.status === 'todo' ? 'chat.now.waits' : 'board.chain.waits.checks');
}

export function cardFact(t: BoardTask, waits: string | null): RowState {
  const stands = cardStanding(t);
  if (stands === 'needsYou') return 'needs-you';
  if (stands === 'working') return 'working';
  return waits ? 'waiting' : 'still';
}
