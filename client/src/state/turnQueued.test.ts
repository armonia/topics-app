/** @covers TURN-CEILING-01 */
import { describe, expect, test } from 'bun:test';
import { _adoptForTests, _readForTests } from './turnQueued';

describe('the chats waiting their place', () => {
  test('a chat is in line until told otherwise, and a new snapshot empties the list', () => {
    _adoptForTests({ type: 'turn:queued', sessionKey: 'topic:a', queued: true });
    expect(_readForTests('topic:a')).toBe(true);
    _adoptForTests({ type: 'turn:queued', sessionKey: 'topic:a', queued: false });
    expect(_readForTests('topic:a')).toBe(false);
    _adoptForTests({ type: 'turn:queued', sessionKey: 'topic:b', queued: true });
    _adoptForTests({ type: 'turn:snapshot' });
    expect(_readForTests('topic:b')).toBe(false);
  });
});
