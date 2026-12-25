/** @covers KANBAN-GOAL-CARD-01 */
import { describe, expect, test } from 'bun:test';
import type { PlanCard, PlanTree } from '../../../../shared/plan';
import type { BoardTask } from '../../lib/board';
import { areaByTask, gatheredIds, goalCounts, goalState, groupCounts, goalsFromPlan, isLive, type GoalForecast } from './goals';

const card = (id: string, status: PlanCard['status'], signals: PlanCard['signals'] = []): PlanCard =>
  ({ id, text: id, status, signals }) as PlanCard;
const milestone = (id: string, title: string, tasks: PlanCard[], status = 'open') => ({
  id, title, status, tasks,
  progress: { total: tasks.length, done: tasks.filter((t) => t.status === 'done').length },
});
const tree = {
  includeDone: true,
  projects: [{
    projectId: 'p', name: 'Project', unplaced: { tasks: [] },
    areas: [
      { id: 'a2', name: 'Server', position: 2, milestones: [milestone('m2', 'ship it ', [card('quiet', 'review'), card('closed', 'done')])] },
      {
        id: 'a1', name: 'Screens', position: 1,
        milestones: [milestone('m1', 'Ship it', [card('asks', 'review', ['stale'])]), milestone('m3', 'Old one', [card('other', 'todo')], 'done')],
      },
    ],
  }],
} as unknown as PlanTree;
const tasks = new Map([
  ['asks', { id: 'asks', waitOnPerson: { reason: 'question' } } as BoardTask],
  ['quiet', { id: 'quiet' } as BoardTask],
]);

describe('goals of the board', () => {
  test('one card per title of a project, the areas as its groups in their order', () => {
    const goals = goalsFromPlan(tree, tasks);
    expect(goals.map((g) => [g.title, g.done, g.total])).toEqual([['Ship it', 1, 3]]);
    expect(goals[0]!.groups.map((g) => g.areaName)).toEqual(['Screens', 'Server']);
    expect(goals[0]!.waiting.map((t) => t.id)).toEqual(['asks']);
    expect(goals[0]!.attention.map((c) => c.id)).toEqual(['asks']);
  });

  test('the finished and the empty goals sink below the ones that move', () => {
    const area = tree.projects[0]!.areas[0]!;
    const three = { ...tree, projects: [{ ...tree.projects[0]!, areas: [{ ...area, milestones: [
      milestone('f', 'Finished', [card('x', 'done')]), milestone('e', 'Empty', []), milestone('o', 'Open', [card('y', 'todo')]),
    ] }] }] } as unknown as PlanTree;
    expect(goalsFromPlan(three, new Map()).map((g) => g.title)).toEqual(['Open', 'Empty', 'Finished']);
  });

  test('only a goal with something left, or waiting, takes room in the columns', () => {
    expect(isLive({ done: 1, total: 3, waiting: [] })).toBe(true);
    expect(isLive({ done: 3, total: 3, waiting: [] })).toBe(false);
    expect(isLive({ done: 0, total: 0, waiting: [] })).toBe(false);
    expect(isLive({ done: 3, total: 3, waiting: [{} as BoardTask] })).toBe(true);
  });

  test('the cards with no area are a group of their goal, and a goal made only of them shows', () => {
    const bigCards = new Map([['p', [
      { title: 'SHIP it', branches: [{ areaId: null, cards: [{ id: 'free', text: 'free', status: 'todo' }] }] },
      { title: 'Only free', branches: [{ areaId: null, cards: [{ id: 'shut', text: 'shut', status: 'done' }, { id: 'left', text: 'left', status: 'todo' }] }] },
    ]]]);
    const goals = goalsFromPlan(tree, tasks, bigCards);
    expect(goals.map((g) => [g.title, g.done, g.total]).sort()).toEqual([['Only free', 1, 2], ['Ship it', 1, 4]]);
    expect(goals.find((g) => g.title === 'Ship it')!.groups.map((g) => g.milestoneId)).toEqual(['m1', 'm2', null]);
    expect([...gatheredIds(goals, tasks)]).toEqual(expect.arrayContaining(['free', 'left', 'shut']));
  });

  test('done of total follows the forecast, which counts mother cards only', () => {
    const goal = goalsFromPlan(tree, tasks)[0]!;
    const forecast = { done: 1, total: 2, branches: [{ areaId: 'a1', done: 0, total: 1 }] } as GoalForecast;
    expect(goalCounts(goal, undefined)).toEqual({ done: 1, total: 3 });
    expect(goalCounts(goal, forecast)).toEqual({ done: 1, total: 2 });
    expect(groupCounts(goal.groups[0]!, forecast)).toMatchObject({ done: 0, total: 1 });
    expect(groupCounts(goal.groups[1]!, forecast)).toMatchObject({ done: 1, total: 2 });
  });

  test('every linked card leaves the columns but the ones that wait for the person', () => {
    expect([...gatheredIds(goalsFromPlan(tree, tasks), tasks)].sort()).toEqual(['closed', 'quiet']);
    expect(areaByTask(tree).get('quiet')).toBe('Server');
  });

  test('the date: not yet, failed, on time, late, finished', () => {
    const forecast: GoalForecast = { eta90: '2027-01-05T00:00:00Z', firstEta90: '2027-01-03T00:00:00Z', computedAt: null, failed: false, brake: null, trends: null };
    const goal = { done: 1, total: 3 };
    expect(goalState(goal, undefined).kind).toBe('computing');
    expect(goalState(goal, null).kind).toBe('unavailable');
    expect(goalState(goal, { ...forecast, eta90: null }).kind).toBe('no_pace');
    expect(goalState(goal, { ...forecast, failed: true }).kind).toBe('failed');
    expect(goalState(goal, forecast)).toMatchObject({ kind: 'late', lateHours: 48 });
    expect(goalState(goal, { ...forecast, firstEta90: forecast.eta90 }).kind).toBe('on_time');
    expect(goalState({ done: 3, total: 3 }, forecast).kind).toBe('finished');
    expect(goalState({ done: 0, total: 0 }, forecast).kind).toBe('empty');
  });
});
