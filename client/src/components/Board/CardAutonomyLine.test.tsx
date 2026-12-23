/**
 * The board's "on their own" figure: the count, the unsigned ones apart, and no
 * zero when there is nothing to count or the read failed.
 *
 * @covers KANBAN-AUTONOMY-01
 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { CardAutonomyText } from './CardAutonomyLine';

const totals = { total: 17, alone: 3, aloneNoReview: 1, aloneClockReview: 2, chat: 5, person: 7, unattributed: 2 };

describe('CardAutonomyText', () => {
  test('prints alone over total, then person, chat and unattributable', () => {
    const html = renderToStaticMarkup(<CardAutonomyText totals={totals} />);
    expect(html.replace(/<[^>]*>|title="[^"]*"/g, '')).toMatch(/3\D+17\D+7\D+5\D+2/);
  });

  test('nothing to count and a failed read are words, not a zero', () => {
    for (const value of [{ ...totals, total: 0, alone: 0, chat: 0, person: 0, unattributed: 0 }, 'failed' as const]) {
      expect(renderToStaticMarkup(<CardAutonomyText totals={value} />).replace(/<[^>]*>|title="[^"]*"/g, '')).not.toMatch(/\b0\b/);
    }
  });
});
