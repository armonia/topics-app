/**
 * Which cards nest under the chat that opened them, and what the nest's header signals.
 *
 * @covers LAYOUT-43
 */
import { describe, expect, test } from 'bun:test';
import type { BoardTask } from '@/lib/board';
import { cardsNestSignal, openCardsByTopic } from './topicCards';

function card(id: string, status: BoardTask['status'], openerTopicId?: string, dispatchState?: BoardTask['dispatchState']): BoardTask {
  return { id, text: id, status, projectId: 'p', openerTopicId, dispatchState } as BoardTask;
}

describe('openCardsByTopic', () => {
  test('groups the open cards under the topic that opened them', () => {
    const byTopic = openCardsByTopic([
      card('a', 'in_progress', 't1', 'running'),
      card('b', 'todo', 't1'),
      card('c', 'review', 't2'),
    ]);
    expect([...byTopic.keys()]).toEqual(['t1', 't2']);
    expect(byTopic.get('t1')!.map((c) => c.id)).toEqual(['a', 'b']);
    expect(byTopic.get('t2')!.map((c) => c.id)).toEqual(['c']);
  });

  test('within a topic: worked first, then waiting for review, then queued, board order among equals', () => {
    const byTopic = openCardsByTopic([
      card('q1', 'todo', 't1'),
      card('r', 'review', 't1'),
      card('q2', 'todo', 't1'),
      card('w', 'in_progress', 't1', 'running'),
    ]);
    expect(byTopic.get('t1')!.map((c) => c.id)).toEqual(['w', 'r', 'q1', 'q2']);
  });

  test('a closed, parked or failed card is not nested, and a topic left with none has no entry', () => {
    const byTopic = openCardsByTopic([
      card('done', 'done', 't1'),
      card('parked', 'backlog', 't1'),
      card('failed', 'in_progress', 't1', 'failed'),
      card('kept', 'review', 't2'),
    ]);
    expect(byTopic.has('t1')).toBe(false);
    expect(byTopic.get('t2')!.map((c) => c.id)).toEqual(['kept']);
  });

  test('a card nobody opened from a chat nests nowhere', () => {
    expect(openCardsByTopic([card('x', 'todo')]).size).toBe(0);
  });
});

describe('cardsNestSignal', () => {
  test('work beats a review waiting, which beats a queue', () => {
    expect(cardsNestSignal([card('a', 'todo'), card('b', 'review'), card('c', 'in_progress', undefined, 'running')])).toBe('working');
    expect(cardsNestSignal([card('a', 'todo'), card('b', 'review')])).toBe('review');
    expect(cardsNestSignal([card('a', 'todo')])).toBe('todo');
    expect(cardsNestSignal([])).toBeNull();
  });
});
