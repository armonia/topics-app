/** @covers KANBAN-FOR-YOU-PHONE-01 */
import { describe, expect, test } from 'bun:test';
import { WORKFLOW_COLUMNS } from '../../../../shared/workflow';
import type { BoardTask } from '../../lib/board';
import { forYouColumn } from './useForYouLanding';

const asks = { id: 'a', status: 'review', humanAsk: 'Is the new page right?', humanAskClass: 'visual', reviewPlace: { section: 'you', reason: { key: 'board.review.ask.question', vars: {} }, lands: true } } as unknown as BoardTask;
const moves = { id: 'm', status: 'review', reviewPlace: { section: 'moving' } } as unknown as BoardTask;
const plain = { id: 'p', status: 'todo' } as unknown as BoardTask;
const land = (cards: Record<string, BoardTask[]>) => forYouColumn(WORKFLOW_COLUMNS, new Map(Object.entries(cards)));

describe('the column «For you» opens on', () => {
  test('Review while a card there asks, whatever is to its right', () => {
    expect(land({ backlog: [plain], review: [moves, asks], ci: [plain], done: [plain] })).toBe('review');
  });
  test('nothing asks: the last column with a card, from the right', () => {
    expect(land({ backlog: [plain], in_progress: [plain], review: [moves] })).toBe('review');
    expect(land({ backlog: [plain], todo: [plain], review: [] })).toBe('todo');
  });
  test('Done only when the others are empty', () => {
    expect(land({ backlog: [plain], done: [plain] })).toBe('backlog');
    expect(land({ done: [plain] })).toBe('done');
  });
  test('nothing anywhere: the row stays', () => {
    expect(land({ backlog: [], review: [] })).toBeNull();
  });
});
