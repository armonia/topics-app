/** @covers PROJECT-16 */
import { expect, test } from 'bun:test';
import { boardIdForPath } from './board';
import { openWorkOfProject } from './projectOpenWork';

const PROJECT = '/work/site';
const board = boardIdForPath(PROJECT);
const command = (cwd: string) => ({ kind: 'command' as const, argv: ['true'], cwd });
const card = { kind: 'card' as const, text: 'x', status: 'todo' as const, labels: [] };

test('counts the open cards, the terminals and the running jobs of one project only', () => {
  expect(openWorkOfProject(PROJECT, {
    cards: [{ projectId: board, status: 'backlog' }, { projectId: board, status: 'review' }, { projectId: board, status: 'done' }, { projectId: 'other', status: 'todo' }],
    terminals: [{ cwd: PROJECT }, { cwd: `${PROJECT}/packages/a` }, { cwd: '/work/site-copy' }],
    jobs: [
      { projectId: board, enabled: true, action: card },
      { projectId: null, enabled: true, action: command(`${PROJECT}/bin`) },
      { projectId: board, enabled: false, action: card },
      { projectId: board, enabled: true, shadow: true, action: card },
      { projectId: 'other', enabled: true, action: command('/work/other') },
    ],
  })).toEqual({ cards: 2, terminals: 2, jobs: 2 });
});
