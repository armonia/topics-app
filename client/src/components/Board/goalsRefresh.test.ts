/** @covers KANBAN-GOAL-CARD-02 */
import { describe, expect, test } from 'bun:test';
import { createGoalsRefresh } from './goalsRefresh';

const run = async (projectId: string | undefined, messages: { type: string; projectId: string }[]) => {
  let reloads = 0;
  const forecasts: string[][] = [];
  const refresh = createGoalsRefresh({ projectId, delay: 5, reload: () => { reloads++; }, reforecast: (ids) => forecasts.push([...ids]) });
  for (const m of messages) refresh.handle(m);
  await new Promise((r) => setTimeout(r, 30));
  refresh.dispose();
  return { reloads, forecasts };
};

describe('what makes the goals read again', () => {
  test('a board ignores the other projects', async () => {
    expect(await run('p', [{ type: 'task:updated', projectId: 'q' }, { type: 'plan:forecast', projectId: 'q' }]))
      .toEqual({ reloads: 0, forecasts: [] });
  });

  test('a burst is one read, the forecasts too', async () => {
    expect(await run(undefined, [
      { type: 'task:updated', projectId: 'p' }, { type: 'task:created', projectId: 'q' },
      { type: 'plan:forecast', projectId: 'p' }, { type: 'plan:forecast', projectId: 'q' }, { type: 'plan:forecast', projectId: 'p' },
    ])).toEqual({ reloads: 1, forecasts: [['p', 'q']] });
  });
});
