/**
 * «PER TE»: what waits for the person, split by the gesture it takes. Whose each card is comes from the one rule the
 * Board button counts with (`whyNotPerson`), so the two numbers are one number. Fields only, never a card's words.
 */
import type { BoardTask, TaskStatus } from '../../../lib/board';
import { HANDS_KINDS, type NotPerson } from '../../../../../shared/person-wait';
import { askClassOf, whyNotPerson } from '../../../lib/personWait';
import { waitsOnPerson } from '../../../lib/waitsOnPerson';
import { forYouPictures } from './forYouText';

export { askClassOf };

/** `do` is what only the person's hands can do, as the asker declared it. `news` asks nothing and is not counted. */
export const FOR_YOU_GROUPS = ['look', 'decide', 'do', 'news'] as const;
export type ForYouGroup = (typeof FOR_YOU_GROUPS)[number];

/** Why a waiting card is not one for the person: said at the foot of the list, never dropped. */
export const ASIDE_REASONS = ['noQuestion', 'sorted', 'automatic', 'stopped', 'old'] as const;
export type AsideReason = Exclude<NotPerson, 'news'>;

export interface ForYou {
  groups: Record<ForYouGroup, BoardTask[]>;
  aside: Record<AsideReason, BoardTask[]>;
}

/** The columns a card can wait in. */
const ORDER: readonly TaskStatus[] = ['review', 'in_progress', 'todo', 'backlog'];

/** Where one waiting card goes: its group, or why it is not the person's. */
export function placeOf(task: BoardTask, now: number): { group: ForYouGroup } | { aside: AsideReason } {
  const why = whyNotPerson(task, now);
  if (why === 'news') return { group: 'news' };
  if (why) return { aside: why };
  if (task.humanAskKind && HANDS_KINDS.has(task.humanAskKind)) return { group: 'do' };
  return { group: askClassOf(task) === 'visual' && forYouPictures(task).length ? 'look' : 'decide' };
}

export function sortForYou(byStatus: Readonly<Record<TaskStatus, readonly BoardTask[]>>, now: number): ForYou {
  const out: ForYou = { groups: { look: [], decide: [], do: [], news: [] }, aside: { noQuestion: [], sorted: [], automatic: [], stopped: [], old: [] } };
  for (const status of ORDER) {
    for (const task of byStatus[status]) {
      if (task.status === 'done' || task.archived || !waitsOnPerson(task)) continue;
      const at = placeOf(task, now);
      if ('group' in at) out.groups[at.group].push(task);
      else out.aside[at.aside].push(task);
    }
  }
  return out;
}

/** The cards of one subject stand together, where the first of them was: the list draws them as one row. */
export function byTopic(cards: readonly BoardTask[]): BoardTask[] {
  const out: BoardTask[] = [];
  for (const card of cards) {
    if (out.includes(card)) continue;
    out.push(card);
    if (card.humanAskTopic) out.push(...cards.filter((c) => c !== card && c.humanAskTopic === card.humanAskTopic));
  }
  return out;
}

/**
 * Newest first, by the date on the row. `stamps` keeps the date each card came in with: one touched while the list is
 * being read keeps its place, and one that arrives goes in at the top.
 */
export function newestFirst(cards: readonly BoardTask[], stamps: Map<string, string>, since: (card: BoardTask) => string): BoardTask[] {
  for (const c of cards) if (!stamps.has(c.id)) stamps.set(c.id, since(c));
  const at = (c: BoardTask) => Date.parse(stamps.get(c.id)!) || 0;
  return [...cards].sort((a, b) => at(b) - at(a) || a.id.localeCompare(b.id));
}

/** How long an answer given here can be taken back before it leaves. */
export const UNDO_MS = 8_000;

/** The classes whose answer may leave on its number alone. Money, public, irreversible, people, none or one nobody knows: confirmed. */
const LIGHT_CLASSES: ReadonlySet<string> = new Set(['visual', 'decision', 'technical', 'system']);

/** Does a number key only choose here, with Enter to confirm? */
export const numberNeedsEnter = (consent: boolean, askClass: string | null | undefined): boolean => consent || !LIGHT_CLASSES.has(askClass ?? '');

/** The card after `id` that still asks; the one before when `id` was the last. Null when nothing else does. */
export function nextCard(cards: readonly BoardTask[], id: string | null, answered: (id: string) => boolean): string | null {
  const at = cards.findIndex((c) => c.id === id);
  const after = cards.slice(at + 1).find((c) => !answered(c.id));
  const before = cards.slice(0, Math.max(0, at)).reverse().find((c) => !answered(c.id));
  return (after ?? before)?.id ?? null;
}
