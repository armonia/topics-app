/** @covers KANBAN-GOAL-CARD-03 */
import { describe, expect, test } from 'bun:test';
import type { PlanTree } from '../../../../shared/plan';
import type { BoardTask } from '../../lib/board';
import { goalBrief, goalDossier } from './goalDossier';
import { goalKey } from './goals';

const task = (id: string, fields: Partial<BoardTask>): [string, BoardTask] => [id, { id, text: id, dispatchState: null, previewImage: null, ...fields } as BoardTask];

describe('goalDossier', () => {
  const tasks = new Map([
    task('old', { status: 'done', completedAt: '2026-01-01T10:00:00Z', previewImage: '/old.png' }),
    task('new', { status: 'done', completedAt: '2026-01-03T10:00:00Z' }),
    task('live', { status: 'in_progress', dispatchState: 'working', inProgressAt: '2026-01-04T10:00:00Z' }),
    task('idle', { status: 'in_progress', inProgressAt: '2026-01-02T10:00:00Z' }),
    task('sent', { status: 'review', reviewAt: '2026-01-05T10:00:00Z', previewImage: '/sent.png' }),
    task('waits', { status: 'todo', dispatchState: 'queued' }),
    task('parked', { status: 'backlog', dispatchState: 'working', inProgressAt: '2026-01-02T10:00:00Z' }),
    task('elsewhere', { status: 'done', completedAt: '2026-01-06T10:00:00Z' }),
  ]);
  const dossier = goalDossier({ cardIds: ['old', 'new', 'live', 'idle', 'sent', 'waits', 'parked', 'sent', 'not-loaded'] }, tasks);

  test('only a card with an agent on it is at work', () => {
    expect(dossier.working.map((t) => t.id)).toEqual(['live']);
  });

  test('done and evidence are its own cards, the latest first, each once', () => {
    expect(dossier.done.map((t) => t.id)).toEqual(['new', 'old']);
    expect(dossier.evidence.map((t) => t.id)).toEqual(['sent', 'old']);
  });

  test('the history has the last step of each card, and skips the ones that never moved', () => {
    expect(dossier.history.map((e) => [e.task.id, e.kind])).toEqual([
      ['sent', 'delivered'], ['live', 'started'], ['new', 'closed'], ['idle', 'started'], ['old', 'closed'],
    ]);
  });
});

test('goalBrief reads every area of the version, whatever the case of its title', () => {
  const milestone = (id: string, title: string, completionCriteria: string | null) => ({ id, title, completionCriteria, expectedResult: null, owner: 'Ada' });
  const tree = { projects: [
    { projectId: 'p', areas: [
      { name: 'Server', milestones: [milestone('m1', 'Ship it', 'Answers in 1 s'), milestone('m2', 'Later', 'No')] },
      { name: 'Screens', milestones: [milestone('m3', 'ship  IT', null)] },
    ] },
    { projectId: 'q', areas: [{ name: 'Server', milestones: [milestone('m4', 'Ship it', 'Other project')] }] },
  ] } as unknown as PlanTree;
  expect(goalBrief(tree, { key: goalKey('p', 'Ship it'), projectId: 'p' }).map((r) => [r.milestoneId, r.areaName, r.completionCriteria]))
    .toEqual([['m1', 'Server', 'Answers in 1 s'], ['m3', 'Screens', null]]);
});
