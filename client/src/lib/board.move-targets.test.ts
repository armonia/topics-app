/**
 * "Move to…" in a card's drawer offers the board of the cards without a
 * project, so a card can leave a project with the same gesture that brings it
 * into one. The drawer does not mount under `bun test` (the `@/` alias), so
 * the wiring is read on its source, like `TaskDetail.test.ts`.
 *
 * @covers KANBAN-144
 */
import { describe, expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { projectMoveTargets, UNASSIGNED_PROJECT_ID, type BoardProjectRef } from './board';

const real: BoardProjectRef[] = [{ projectId: 'one-abc', name: 'one', path: '/p/one' }];

describe('projectMoveTargets', () => {
  test('the projectless board comes first, then the real projects', () => {
    const got = projectMoveTargets(real, 'No project')!;
    expect(got.map((p) => p.projectId)).toEqual([UNASSIGNED_PROJECT_ID, 'one-abc']);
    expect(got[0]!.name).toBe('No project');
  });

  test('a project index still loading stays loading', () => {
    expect(projectMoveTargets(null, 'No project')).toBeNull();
  });

  test('the drawer hands these targets to its move menu', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(join(here, '../components/Board/TaskDetail.tsx'), 'utf8');
    expect(src).toContain('projectMoveTargets(projects');
    expect(src.match(/projects=\{moveTargets\}/g)?.length).toBe(2);
  });
});
