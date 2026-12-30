/** @covers FEEDCOST-02 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BoardTask } from '../../lib/board';
import { NO_FILTERS } from './constants';
import { OriginFilterBar } from './OriginFilterBar';

// Owner «board» for every card (no creator, no assignee, no channel); one closed card still waits on the person.
const card = (id: string, status: string, waits = false) =>
  ({ id, text: id, status, labels: [], waitOnPerson: waits ? { kind: 'review' } : null,
    ...(status === 'review' ? { reviewPlace: { section: 'moving', at: { key: 'board.review.at.checks' }, lands: true } } : {}) }) as unknown as BoardTask;
const tasks = [card('open-1', 'todo', true), card('open-2', 'review'), card('done-1', 'done', true), card('done-2', 'done'), card('done-3', 'done')];

/** The number a chip shows, read from its own button. */
const chipCount = (html: string, testId: string): string | undefined =>
  new RegExp(`data-testid="${testId}"[^>]*>.*?<span class="tabular-nums[^"]*">(\\d+)</span></button>`).exec(html)?.[1];

const render = (doneShown: boolean) => renderToStaticMarkup(
  <OriginFilterBar tasks={tasks} doneShown={doneShown} filters={NO_FILTERS} onChange={() => {}} personName={null} />,
);

describe('the origin chips count what their choice would show', () => {
  test('with Done hidden no closed card is counted', () => {
    const html = render(false);
    expect(chipCount(html, 'board-owner-board')).toBe('2');
    expect(chipCount(html, 'board-needs-me')).toBe('1');
  });

  test('with Done on screen the closed cards count too', () => {
    const html = render(true);
    expect(chipCount(html, 'board-owner-board')).toBe('5');
    expect(chipCount(html, 'board-needs-me')).toBe('2');
  });
});
