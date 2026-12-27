/** @covers LAYOUT-47 */
import { describe, expect, test } from 'bun:test';
import { mostUrgent, rowState } from './rowState';

describe('the one state of a row', () => {
  test('a stopped agent asks, whatever else is going on', () => {
    expect(rowState({ tier: 'needs-you', working: true, news: 3 })).toBe('needs-you');
  });
  test('a pinned question does not stop the work, and asks once it is quiet', () => {
    expect(rowState({ tier: null, working: true, asks: true })).toBe('working');
    expect(rowState({ tier: 'done', asks: true })).toBe('needs-you');
  });
  test('finished and not seen is unread; seen is still', () => {
    expect(rowState({ tier: 'done' })).toBe('unread');
    expect(rowState({ tier: null, news: 2 })).toBe('unread');
    expect(rowState({ tier: null })).toBe('still');
  });
  test('a folded row says the most urgent of what it hides', () => {
    expect(mostUrgent(['still', 'unread', 'working'])).toBe('working');
    expect(mostUrgent(['error', 'needs-you'])).toBe('needs-you');
    expect(mostUrgent([])).toBe('still');
  });
});
