/**
 * The pure helpers of the mail rules panel: order, condition text, moves, refusal text.
 *
 * @covers MAIL-09
 */
import { describe, expect, test } from 'bun:test';
import { ApiError } from './apiBase';
import { conditionParts, movedPosition, refusalMessage, rulesByMailbox, type MailRuleView } from './mailRules';

const rule = (id: string, mailbox: string, position: number): MailRuleView => ({
  id, mailbox, position, name: id, condition: { from: 'a@b.test' }, actions: [{ kind: 'alert' }],
  stop: false, enabled: true, createdAt: '2026-01-01T00:00:00Z',
});

describe('rulesByMailbox', () => {
  test('groups by mailbox and orders by position', () => {
    const groups = rulesByMailbox([rule('b', 'work', 2), rule('x', 'home', 1), rule('a', 'work', 1)]);
    expect(groups.map((g) => g.mailbox)).toEqual(['work', 'home']);
    expect(groups[0]!.rules.map((r) => r.id)).toEqual(['a', 'b']);
  });
});

describe('conditionParts', () => {
  test('lists only the fields that are set', () => {
    expect(conditionParts({ from: '@b.test', messageClass: 'invoice' })).toEqual([
      { field: 'from', value: '@b.test' }, { field: 'class', value: 'invoice' },
    ]);
  });
});

describe('movedPosition', () => {
  test('stops at the edges', () => {
    expect(movedPosition(rule('a', 'm', 1), 3, -1)).toBeNull();
    expect(movedPosition(rule('a', 'm', 3), 3, 1)).toBeNull();
    expect(movedPosition(rule('a', 'm', 2), 3, 1)).toBe(3);
  });
});

describe('refusalMessage', () => {
  test('reads the sentence the server put next to the refusal code', () => {
    const err = new ApiError(400, 'refused', { message: 'the rule has no name' });
    // `Object.assign` overwrites the Error message with the sentence.
    expect(refusalMessage(err, 'fallback')).toBe('the rule has no name');
  });
  test('falls back when only the code came', () => {
    expect(refusalMessage(new ApiError(400, 'refused'), 'fallback')).toBe('fallback');
    expect(refusalMessage('x', 'fallback')).toBe('fallback');
  });
});
