/**
 * The board's "on their own" figure: the count, the unsigned ones apart, and no
 * zero when there is nothing to count or the read failed.
 *
 * @covers KANBAN-AUTONOMY-01
 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { CardAutonomyText } from './CardAutonomyLine';

const totals = { total: 10, alone: 3, aloneNoReview: 1, aloneClockReview: 2, unattributed: 4, touched: 3 };

describe('CardAutonomyText', () => {
  test('prints alone over total and the unattributable apart', () => {
    const html = renderToStaticMarkup(<CardAutonomyText totals={totals} />);
    expect(html).toMatch(/3\D+10/);
    expect(html).toMatch(/4/);
  });

  test('nothing to count and a failed read are words, not a zero', () => {
    for (const value of [{ ...totals, total: 0, alone: 0, unattributed: 0 }, 'failed' as const]) {
      expect(renderToStaticMarkup(<CardAutonomyText totals={value} />).replace(/<[^>]*>|title="[^"]*"/g, '')).not.toMatch(/\b0\b/);
    }
  });
});
