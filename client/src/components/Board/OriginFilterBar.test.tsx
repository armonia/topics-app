/** @covers FEEDCOST-02 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BoardTask } from '../../lib/board';
import { NO_FILTERS } from './constants';
import { OriginFilterBar } from './OriginFilterBar';

// Owner «board» for every card (no creator, no assignee, no channel); one closed card still waits on the person.
const card = (id: string, status: string, waits = false) =>
  ({ id, text: id, status, labels: [], waitOnPerson: waits ? { kind: 'review' } : null }) as unknown as BoardTask;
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

describe('the origin chips of a capped read count the closed cards from their origins', () => {
  // The full board: 2 open cards and 40 closed ones, 30 of them from agent «jarvis» and 10 from nobody.
  const jarvisDone = (i: number) => ({ ...card(`j-${i}`, 'done'), createdBy: 'agent:jarvis' }) as BoardTask;
  const full = [card('open-1', 'todo'), card('open-2', 'review'), ...Array.from({ length: 30 }, (_, i) => jarvisDone(i)), ...Array.from({ length: 10 }, (_, i) => card(`b-${i}`, 'done'))];
  // What the capped read carries: the open cards, the 4 newest closed ones, and the groups of ALL 40.
  const capped = [full[0]!, full[1]!, full[2]!, full[3]!, full[32]!, full[33]!];
  const groups = [
    { createdBy: 'agent:jarvis', assignedTo: null, count: 30 },
    { createdBy: null, assignedTo: null, count: 10 },
  ] as unknown as import('../../lib/board').DoneOrigin[];
  const html = (rows: readonly BoardTask[], origins: typeof groups | null) => renderToStaticMarkup(
    <OriginFilterBar tasks={rows} doneOrigins={origins} doneShown filters={NO_FILTERS} onChange={() => {}} personName={null} />,
  );

  test('the numbers are those of the complete list', () => {
    const complete = html(full, null);
    const fromGroups = html(capped, groups);
    expect(chipCount(complete, 'board-owner-agent-jarvis')).toBe('30');
    expect(chipCount(complete, 'board-owner-board')).toBe('12');
    expect(chipCount(fromGroups, 'board-owner-agent-jarvis')).toBe(chipCount(complete, 'board-owner-agent-jarvis'));
    expect(chipCount(fromGroups, 'board-owner-board')).toBe(chipCount(complete, 'board-owner-board'));
  });

  test('without the groups the capped rows undercount, which is why they ride the answer', () => {
    expect(chipCount(html(capped, null), 'board-owner-agent-jarvis')).toBe('2');
  });
});
