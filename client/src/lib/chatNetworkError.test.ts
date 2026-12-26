/**
 * @covers CHAT-NETERR-01
 */
import { describe, expect, test } from 'bun:test';
import { chatFailure, networkFailureOf, retryChatFailure, withoutNetworkFailures } from './chatNetworkError';

describe('a transport failure in the chat', () => {
  test('the text of each engine becomes the operation that failed, never the browser sentence', () => {
    for (const text of ['Load failed', 'Failed to fetch', 'NetworkError when attempting to fetch resource.', 'network error']) {
      expect(networkFailureOf(chatFailure('s', new TypeError(text), 'delete', 'x'))).toBe('delete');
    }
  });

  test('what the server said stays as it said it', () => {
    const value = chatFailure('s', new Error('Il messaggio non esiste più'), 'delete', 'x');
    expect(value).toBe('Il messaggio non esiste più');
    expect(networkFailureOf(value)).toBeNull();
  });

  test('Retry redoes the operation that failed', () => {
    let done = 0;
    chatFailure('s', new TypeError('Load failed'), 'switch', 'x', () => { done++; });
    retryChatFailure('s');
    expect(done).toBe(1);
  });

  test('on the way back transport lines go, real ones stay, and a conversation never loaded is read again', () => {
    let reads = 0;
    const history = chatFailure('a', new TypeError('Load failed'), 'history', 'x', () => { reads++; });
    const next = withoutNetworkFailures({ a: history, b: 'quota exhausted', c: null });
    expect(next).toEqual({ a: null, b: 'quota exhausted', c: null });
    expect(reads).toBe(1);
    const untouched = { b: 'quota exhausted' };
    expect(withoutNetworkFailures(untouched)).toBe(untouched);
  });

  test('a message that never went out stays signalled on the way back, with its Retry', () => {
    let resent = 0;
    const errors = {
      a: chatFailure('a', new TypeError('Load failed'), 'edit', 'x', () => { resent++; }),
      b: chatFailure('b', new TypeError('Load failed'), 'answer', 'x'),
    };
    expect(withoutNetworkFailures(errors)).toBe(errors);
    retryChatFailure('a');
    expect(resent).toBe(1);
  });
});
