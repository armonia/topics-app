/**
 * A project's board tab and its sidebar row show the cards per open column,
 * to do, in progress and review, in the global board's column colours, each
 * number naming its column in the tooltip.
 * @covers LAYOUT-USAB-10
 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BoardTask, TaskStatus } from '../../lib/board';
import { STATUS_LABEL } from '../../lib/board';
import { projectStatusCounts, projectStatusCountsById } from '../../lib/boardTabCounts';
import { BoardStatusTrail } from './BoardStatusTrail';
import { STATUS_ICON_COLOR } from './constants';

const task = (id: string, status: TaskStatus, projectId = 'topics-app-1a2b') =>
  ({ id, status, projectId, text: id, labels: [] }) as unknown as BoardTask;

// The scenario: 4 to do, 2 in progress, 1 in review, plus work that is not counted.
const TASKS = [
  ...[1, 2, 3, 4].map((i) => task(`t${i}`, 'todo')),
  task('p1', 'in_progress'), task('p2', 'in_progress'),
  task('r1', 'review'),
  task('b1', 'backlog'), task('d1', 'done'),
  task('x1', 'todo', 'other-9z9z'),
];

describe('projectStatusCounts', () => {
  test('to do, in progress, review, in the board order, for that project only', () => {
    expect(projectStatusCounts(TASKS, 'topics-app-1a2b')).toEqual([
      { status: 'todo', n: 4 }, { status: 'in_progress', n: 2 }, { status: 'review', n: 1 },
    ]);
  });
  test('the sidebar map counts the same as the tab, per board', () => {
    const byId = projectStatusCountsById(TASKS);
    expect(byId.get('topics-app-1a2b')).toEqual(projectStatusCounts(TASKS, 'topics-app-1a2b'));
    expect(byId.get('other-9z9z')).toEqual([{ status: 'todo', n: 1 }]);
  });
  test('an empty column draws no zero', () => {
    expect(projectStatusCounts([task('t', 'todo')], 'topics-app-1a2b')).toEqual([{ status: 'todo', n: 1 }]);
    expect(projectStatusCounts([], 'topics-app-1a2b')).toEqual([]);
  });
});

describe('BoardStatusTrail', () => {
  test('each number wears its column colour and names its column', () => {
    const html = renderToStaticMarkup(<BoardStatusTrail counts={projectStatusCounts(TASKS, 'topics-app-1a2b')} testId="tab-board-status-counts" />);
    for (const [status, n] of [['todo', 4], ['in_progress', 2], ['review', 1]] as const) {
      expect(html).toContain(`data-testid="tab-board-status-counts-${status}" title="${STATUS_LABEL[status]}: ${n}" class="${STATUS_ICON_COLOR[status]}">${n}</span>`);
    }
  });
  test('nothing open, nothing drawn', () => {
    expect(renderToStaticMarkup(<BoardStatusTrail counts={[]} testId="x" />)).toBe('');
  });
});
