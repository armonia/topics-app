/** @covers KANBAN-GOAL-CARD-02, FEEDCOST-08 */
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

describe('a frame the tree can be written from', () => {
  const card = { type: 'task:updated', projectId: 'p', task: { id: 'c' } };
  const run = async (repairMs: number, messages: object[], written: boolean) => {
    let reloads = 0;
    const refresh = createGoalsRefresh({ projectId: undefined, delay: 5, repairMs, reload: () => { reloads++; }, reforecast: () => {}, write: () => written });
    for (const m of messages) refresh.handle(m);
    await new Promise((r) => setTimeout(r, 30));
    refresh.dispose();
    return reloads;
  };

  test('costs no read until the repair is due', async () => {
    expect(await run(60_000, [card, card], true)).toBe(0);
  });

  test('is repaired by one read once it is', async () => {
    expect(await run(10, [card, card], true)).toBe(1);
  });

  test('a frame that cannot be written reads at once', async () => {
    expect(await run(60_000, [card], false)).toBe(1);
  });
});

test('a reconnection reads the tree without waiting for a card to move', () => {
  let reloads = 0;
  const refresh = createGoalsRefresh({ projectId: 'p', reload: () => { reloads++; }, reforecast: () => {} });
  refresh.reconnected();
  refresh.dispose();
  expect(reloads).toBe(1);
});
