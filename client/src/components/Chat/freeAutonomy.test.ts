/**
 * «Free» is the person's, chat by chat: a new chat never starts on it because another chat did.
 *
 * @covers PERSON-GESTURE-01
 */
import { describe, expect, test } from 'bun:test';
import { autonomyKey, seedAutonomy, type KeyValueStore } from '../../lib/composerMemory';
import { startingAutonomy } from './freeAutonomy';

function start(topicId: string, stored: Record<string, string>, topicAutonomy?: string) {
  const store: KeyValueStore = { getItem: (k) => stored[k] ?? null, setItem() {}, removeItem() {} };
  return startingAutonomy(topicId, seedAutonomy({ topicId, topicAutonomy, store }), store);
}

describe('startingAutonomy', () => {
  test('a new chat does not inherit «Free» from the last one', () => {
    expect(start('draft:a', { 'autonomy:last': 'yolo' })).toBeNull();
  });

  test('«Free» chosen on this draft stays', () => {
    expect(start('draft:a', { [autonomyKey('draft:a')]: 'yolo' })).toBe('yolo');
  });

  test('a chat on the server shows its own level, «Free» included', () => {
    expect(start('t1', { 'autonomy:last': 'ask' }, 'yolo')).toBe('yolo');
  });

  test('an unknown level is no level', () => {
    expect(start('t1', {}, 'root')).toBeNull();
  });
});
