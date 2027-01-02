/** @covers KANBAN-FOR-YOU-LIST-01, HOLD-31 */
import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BoardTask } from '../../../lib/board';
import { sortForYou } from './forYouModel';
import { forYouPlace } from './forYouPlace';
import { ForYouView } from './ForYouView';

const NOW = Date.parse('2026-12-31T12:00:00Z');
const asks = (id: string, humanAsk: string, over: Partial<BoardTask> = {}) => ({
  id, projectId: 'p', text: `Card ${id}`, status: 'review', humanAsk, humanAskClass: 'decision', waitOnPerson: { reason: 'human_ask' },
  updatedAt: '2026-12-31T10:00:00Z', reviewAt: '2026-12-31T10:00:00Z', ...over,
} as unknown as BoardTask);

const draw = (board: string, review: BoardTask[]) => renderToStaticMarkup(
  <ForYouView
    boardId={board} sorted={sortForYou({ backlog: [], todo: [], in_progress: [], review, done: [] }, NOW)} working={[]} liveById={new Map()}
    loading={false} narrow locale="it" onOpenCard={() => {}} onRefetch={() => {}}
  />,
);
const rowsOf = (html: string) => [...html.matchAll(/data-for-you-row="(\w+)"/g)].map((m) => m[1]);

test('the questions to be said again have a closed row of their own, above what does not wait for you', () => {
  const clear = asks('clear', 'Do I keep both pages open?');
  const torn = asks('torn', 'The copies take 6 GB. Do I delete them tonight?');
  const technical = asks('technical', 'Which cache do I clear tonight?', { humanAskClass: 'technical' });
  const html = draw('closed', [clear, torn, technical]);
  expect(rowsOf(html), 'both rows are closed').toEqual(['clear']);
  const [unclear, aside] = [html.indexOf('for-you-unclear-toggle'), html.indexOf('for-you-aside-toggle')];
  expect(unclear > 0 && aside > unclear).toBe(true);
  expect([...html.matchAll(/· (\d+)/g)].map((m) => m[1]), 'each has its own count').toEqual(['1', '1']);

  forYouPlace('opened').open = new Set(['unclear']);
  const opened = draw('opened', [clear, torn]);
  expect(rowsOf(opened)).toEqual(['clear', 'torn']);
  expect(opened, 'by the name of the card, never by half of its question').toContain('Card torn');
  expect(opened).not.toContain('for-you-aside-toggle');

  expect(draw('none', [clear]), 'at zero there is no row').not.toContain('for-you-unclear');
});
