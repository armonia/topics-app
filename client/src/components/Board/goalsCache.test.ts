/** @covers KANBAN-GOAL-CARD-02 */
import { describe, expect, test } from 'bun:test';
import type { PlanTree } from '../../../../shared/plan';
import { GOALS_CACHE_KEY, GOALS_CACHE_MAX, recallGoals, rememberGoals } from './goalsCache';

const store = () => {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
};
const size = (s: ReturnType<typeof store>) => [...s.data.values()].reduce((n, v) => n + v.length, 0);
const card = (i: number, status = 'todo') => ({ id: `c${i}`, text: 'x'.repeat(150), status, signals: [], sources: [{ label: 'y'.repeat(500) }] });
const tree = (open: number, closed = 0): PlanTree => ({
  includeDone: true,
  projects: [{
    projectId: 'p', name: 'P', unplaced: { tasks: Array.from({ length: 2000 }, (_, i) => card(i, 'done')) },
    areas: [{ id: 'a', projectId: 'p', name: 'A', position: 1, milestones: [
      { id: 'm', areaId: 'a', title: 'T', status: 'open', progress: { done: 0, total: open }, tasks: Array.from({ length: open }, (_, i) => card(i)) },
      { id: 'n', areaId: 'a', title: 'Old', status: 'done', progress: { done: closed, total: closed }, tasks: Array.from({ length: closed }, (_, i) => card(i, 'done')) },
    ] }],
  }],
}) as unknown as PlanTree;

describe('the goals kept between two loads', () => {
  test('keeps only areas and open goals', () => {
    const s = store();
    rememberGoals('p', { tree: tree(100, 50), forecasts: [] }, s);
    const kept = recallGoals('p', s).tree!.projects[0]!;
    expect(kept.areas[0]!.milestones.map((m) => m.id)).toEqual(['m']);
    expect(kept.unplaced.tasks).toEqual([]);
    expect(size(s)).toBeLessThan(40_000);
  });

  test('every board together stays under the ceiling, the latest kept', () => {
    const s = store();
    for (let i = 0; i < 20; i++) rememberGoals(`p${i}`, { tree: tree(150), forecasts: [] }, s);
    expect(size(s)).toBeLessThanOrEqual(GOALS_CACHE_MAX);
    expect(recallGoals('p19', s).tree).not.toBeNull();
    expect(recallGoals('p0', s).tree).toBeNull();
  });

  test('a board larger than the ceiling is not kept', () => {
    const s = store();
    rememberGoals('p', { tree: tree(2000), forecasts: [] }, s);
    expect(s.data.has(GOALS_CACHE_KEY)).toBe(false);
  });
});
