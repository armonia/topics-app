/**
 * The board's card count: no person, unsigned apart, signed by a person, and no
 * zero when there is nothing to count or the read failed.
 *
 * @covers KANBAN-AUTONOMY-01
 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { CardAutonomyText } from './CardAutonomyLine';

const totals = { total: 17, noPerson: 8, alone: 3, aloneNoReview: 1, aloneClockReview: 2, chat: 5, person: 7, unattributed: 2 };

describe('CardAutonomyText', () => {
  test('prints the total, then no person, unattributable and person', () => {
    const html = renderToStaticMarkup(<CardAutonomyText totals={totals} />);
    expect(html.replace(/<[^>]*>|title="[^"]*"/g, '')).toMatch(/17\D+8\D+2\D+17\D+7/);
  });

  test('one card is written in the singular', () => {
    const one = { ...totals, total: 1, noPerson: 0, alone: 0, chat: 0, person: 0, unattributed: 1 };
    expect(renderToStaticMarkup(<CardAutonomyText totals={one} />)).toContain('1 card finita:');
  });

  test('nothing to count and a failed read are words, not a zero', () => {
    for (const value of [{ ...totals, total: 0, noPerson: 0, alone: 0, chat: 0, person: 0, unattributed: 0 }, 'failed' as const]) {
      expect(renderToStaticMarkup(<CardAutonomyText totals={value} />).replace(/<[^>]*>|title="[^"]*"/g, '')).not.toMatch(/\b0\b/);
    }
  });
});
