/** @covers LAYOUT-47, LAYOUT-51 */
import { describe, expect, test } from 'bun:test';
import { BellRing, Hourglass, MessageCircleQuestion, TriangleAlert } from 'lucide-react';
import { FACT_SIGNALS, fillsRow, mostUrgent, rowState, saysMore, signOf, type RowState } from './rowState';

describe('the one state of a row', () => {
  test('whoever asks comes first, stopped or at work', () => {
    expect(rowState({ tier: 'needs-you', working: true, news: 3 })).toBe('needs-you');
    expect(rowState({ tier: null, working: true, asks: true })).toBe('needs-you');
    expect(rowState({ tier: 'error', asks: true })).toBe('needs-you');
  });
  test('the order: asks, error, at work, news, waits, still', () => {
    const facts = { working: true, news: 2, waiting: true } as const;
    expect(rowState({ tier: 'error', ...facts })).toBe('error');
    expect(rowState({ tier: 'done', ...facts })).toBe('working');
    expect(rowState({ tier: 'done', waiting: true })).toBe('unread');
    expect(rowState({ tier: null, waiting: true })).toBe('waiting');
    expect(rowState({ tier: null })).toBe('still');
    expect(mostUrgent(['still', 'waiting', 'unread', 'working'])).toBe('working');
    expect(mostUrgent(['waiting', 'still'])).toBe('waiting');
    expect(mostUrgent(['error', 'needs-you'])).toBe('needs-you');
    expect(mostUrgent([])).toBe('still');
  });
  test('each fact has its sign, and only the ones for the person a colour', () => {
    expect([signOf('needs-you'), signOf('needs-you', true), signOf('error', true), signOf('waiting', true)]).toEqual([BellRing, MessageCircleQuestion, TriangleAlert, Hourglass]);
    expect((Object.keys(FACT_SIGNALS) as RowState[]).filter((s) => fillsRow(s))).toEqual(['needs-you', 'error', 'unread']);
    expect((Object.keys(FACT_SIGNALS) as RowState[]).filter((s) => signOf(s) === null)).toEqual(['working', 'unread', 'still']);
    expect(saysMore('waiting') && !saysMore('working')).toBe(true);
    expect(FACT_SIGNALS.waiting.ink + FACT_SIGNALS.waiting.chip).not.toContain('amber');
  });
});
