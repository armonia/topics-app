/** @covers FEEDCOST-08 */
import { describe, expect, test } from 'bun:test';
import type { PlanTree } from '../../../../shared/plan';
import type { BoardTask } from '../../lib/board';
import { writeGoalFrame } from './goalsFrame';

const tree = {
  projects: [{
    projectId: 'p', name: 'P',
    unplaced: { tasks: [{ id: 'loose', text: 'loose', status: 'todo', signals: [] }] },
    areas: [{ id: 'a', milestones: [{ id: 'm', tasks: [
      { id: 'mum', text: 'mum', status: 'todo', signals: [], children: [{ id: 'kid', text: 'kid', status: 'todo', signals: [] }] },
      { id: 'shut', status: 'done', signals: [] },
    ] }] }],
  }],
} as unknown as PlanTree;

const frame = (id: string, extra: Partial<BoardTask> = {}) =>
  ({ id, text: id, status: 'todo', archived: false, parentTaskId: null, ...extra }) as BoardTask;

describe('a card frame written into the plan tree', () => {
  test('a card that stayed as it was leaves the tree alone', () => {
    expect(writeGoalFrame(tree, frame('loose'))).toBe(tree);
    expect(writeGoalFrame(tree, frame('kid', { parentTaskId: 'mum' }))).toBe(tree);
    expect(writeGoalFrame(tree, frame('shut', { status: 'done' }))).toBe(tree);
  });

  test('a new title is written where the card is, cut like the server cuts it', () => {
    const out = writeGoalFrame(tree, frame('kid', { parentTaskId: 'mum', text: 'x'.repeat(300) }))!;
    expect(out.projects[0]!.areas[0]!.milestones[0]!.tasks[0]!.children![0]!.text).toHaveLength(200);
    expect(out.projects[0]!.unplaced.tasks).toBe(tree.projects[0]!.unplaced.tasks);
  });

  test('what the frame cannot say takes a read', () => {
    expect(writeGoalFrame(tree, frame('loose', { status: 'review' }))).toBeNull();
    expect(writeGoalFrame(tree, frame('loose', { archived: true }))).toBeNull();
    expect(writeGoalFrame(tree, frame('loose', { parentTaskId: 'mum' }))).toBeNull();
    expect(writeGoalFrame(tree, frame('kid'))).toBeNull();
    expect(writeGoalFrame(tree, frame('unknown'))).toBeNull();
  });

  test('a closed or archived card the tree never held asks nothing', () => {
    expect(writeGoalFrame(tree, frame('old', { status: 'done' }))).toBe(tree);
    expect(writeGoalFrame(tree, frame('gone', { archived: true }))).toBe(tree);
  });
});
