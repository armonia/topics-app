/**
 * NO LINE WITHOUT AN ESTIMATE. Dotted from end to end it measured nothing, and
 * read as a stray underline of the tab.
 *
 * @covers KANBAN-WORK-METER-02
 */
import { expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { MeterWork } from '../../lib/meterReading';
import { RowLine } from './RowLine';

const MIN = 60_000;
const since = new Date(Date.now() - 5 * MIN).toISOString();
const draw = (work: MeterWork | null) => renderToStaticMarkup(createElement(RowLine, { work, leads: 1 }));

test('a row at work has the line of its estimate, and nothing without one', () => {
  const clock = { since, bookedMs: 0 } as MeterWork['clock'];
  expect(draw({ state: 'working', clock: { ...clock, plan: { firstMs: 20 * MIN, currentMs: 20 * MIN } } as unknown as MeterWork['clock'] })).toContain('data-testid="work-line"');
  expect(draw({ state: 'working', clock })).toBe('');
  expect(draw(null)).toBe('');
});
