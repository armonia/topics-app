/**
 * The overviews of the board: what a square says, which version holds a card,
 * where a tile sits when it opens.
 *
 * @covers KANBAN-108
 */
import { describe, expect, test } from 'bun:test';
import type { BoardTask } from '../../lib/board';
import { byTone, cardTone, countTones, openedOrder, packColumns, projectColumns, splitByVersion, squaresHeight, tileRows, type CardTone } from './overviewModel';
import type { Goal } from './goals';

const wait = { reason: 'review' } as BoardTask['waitOnPerson'];
const moving = { section: 'moving', at: { key: 'review.at.checks' } } as unknown as BoardTask['reviewPlace'];
const task = (id: string, over: Partial<BoardTask> = {}) => ({ id, status: 'todo', dispatchState: null, waitOnPerson: null, ...over }) as BoardTask;

describe('a square', () => {
  test('amber only when the card waits for the person, even with an agent on it', () => {
    const cases: [Partial<BoardTask>, CardTone][] = [
      [{ waitOnPerson: wait, status: 'review' }, 'wait'],
      [{ waitOnPerson: wait, dispatchState: 'working' }, 'wait'],
      [{ dispatchState: 'working' }, 'working'],
      [{ dispatchState: 'starting' }, 'working'],
      [{ dispatchState: 'queued' }, 'idle'],
      [{ dispatchState: 'working', status: 'review', reviewPlace: moving }, 'idle'],
      [{ status: 'review' }, 'wait'],
      [{ status: 'done', waitOnPerson: wait }, 'done'],
      [{}, 'idle'],
    ];
    for (const [over, tone] of cases) expect(cardTone(task('a', over))).toBe(tone);
  });
  test('waiting, working, still, closed; the board\'s order inside each', () => {
    const list = [task('1'), task('2', { status: 'done' }), task('3', { waitOnPerson: wait }), task('4', { dispatchState: 'working' }), task('5')];
    expect(byTone(list).map((t) => t.id)).toEqual(['3', '4', '1', '5', '2']);
    expect(countTones(list)).toEqual({ wait: 1, working: 1, idle: 2, done: 1 });
  });
});

describe('versions', () => {
  const goal = (key: string, projectId: string, cardIds: string[]) => ({ key, projectId, cardIds }) as Goal;
  const goals = [goal('v1', 'p', ['1', '2']), goal('v2', 'p', ['2', '3']), goal('v3', 'p', []), goal('other', 'q', ['4']), goal('child', 'c', ['5'])];
  test('no card is lost: each is in one version or in «no version»', () => {
    const { versions, loose } = splitByVersion(['1', '2', '3', '4'].map((id) => task(id)), 'p', goals, { keepEmpty: () => false });
    expect(versions.map((v) => [v.goal.key, v.tasks.map((t) => t.id)])).toEqual([['v1', ['1', '2']], ['v2', ['3']]]);
    expect(loose.map((t) => t.id)).toEqual(['4']);
  });
  test('an empty version shows when no filter hides cards; a merged project brings its own', () => {
    const { versions } = splitByVersion([task('5')], 'p', goals, { parentOf: new Map([['c', 'p']]), keepEmpty: (g) => g.key === 'v3' });
    expect(versions.map((v) => v.goal.key)).toEqual(['v3', 'child']);
  });
});

describe('tiles', () => {
  test('two to a row on a phone, five on a laptop, ten at most', () => {
    expect([355, 740, 1156, 3150].map(projectColumns)).toEqual([2, 3, 5, 10]);
  });
  test('a wide tile leaves its hole to a later one', () => {
    expect(tileRows([1, 1, 2, 1, 1], 3)).toEqual([0, 0, 1, 0, 1]);
  });
  test('opening a tile keeps the rows above it as they were', () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    const spans = [1, 1, 2, 1, 1, 1, 1];
    // Rows: a b d / c c e / f g. Opening e keeps a b d above; c, f, g go below.
    expect(openedOrder(ids, 'e', spans, 3)).toEqual(['a', 'b', 'd', 'e', 'c', 'f', 'g']);
    expect(openedOrder(ids, 'b', spans, 3)[0]).toBe('b');
    expect(openedOrder(ids, 'gone', spans, 3)).toEqual(ids);
  });
  test('versions pack in the shortest column', () => {
    expect(packColumns([100, 20, 20, 20], 2, 0)).toEqual([[0], [1, 2, 3]]);
  });
  test('squares wrap', () => {
    expect(squaresHeight(0, 100)).toBe(0);
    expect(squaresHeight(8, 101)).toBe(10);
    expect(squaresHeight(9, 101)).toBe(23);
  });
});
