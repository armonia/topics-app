/**
 * THE CARDS A CHAT OPENED, grouped under that chat's sidebar row.
 *
 * Only the cards still in play are nested: queued (`todo`), being worked and
 * waiting for review. A closed, failed or parked card has nothing left for the
 * row to say, so it stays on the board only.
 */
import type { BoardTask } from '@/lib/board';
import { taskCardPhase, type TaskCardPhase } from '@/lib/taskCardState';

/** The phases nested, in the order the nest lists them: what moves first, then what waits on you. */
const NESTED_CARD_ORDER: readonly TaskCardPhase[] = ['working', 'review', 'todo'];

/**
 * Open cards by the topic that opened them; a topic with none has no entry.
 * Within a topic, by phase (NESTED_CARD_ORDER), then in board order.
 */
export function openCardsByTopic(tasks: readonly BoardTask[]): Map<string, BoardTask[]> {
  const byTopic = new Map<string, BoardTask[]>();
  for (const t of tasks) {
    if (!t.openerTopicId || !NESTED_CARD_ORDER.includes(taskCardPhase(t))) continue;
    const list = byTopic.get(t.openerTopicId);
    if (list) list.push(t); else byTopic.set(t.openerTopicId, [t]);
  }
  const rank = (t: BoardTask) => NESTED_CARD_ORDER.indexOf(taskCardPhase(t));
  for (const list of byTopic.values()) list.sort((x, y) => rank(x) - rank(y));
  return byTopic;
}

/** What the nest's header signals: work beats a review waiting, which beats a queue. */
export function cardsNestSignal(cards: readonly BoardTask[]): 'working' | 'review' | 'todo' | null {
  const phases = new Set(cards.map(taskCardPhase));
  if (phases.has('working')) return 'working';
  if (phases.has('review')) return 'review';
  if (phases.has('todo')) return 'todo';
  return null;
}
