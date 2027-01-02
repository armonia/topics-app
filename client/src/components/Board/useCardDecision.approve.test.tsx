/**
 * «Approve» on a card, left alone: nothing leaves during the pause, then the review route gets the approval. The hook
 * is read from a static render and its answer picked as a click would; the server side of that request is
 * `native/server-app/src/wire/landing/tests/approve.rs`, the pause and «Undo» are drawn by `tests/e2e/board-decide-on-card.spec.ts`.
 *
 * @covers KANBAN-REVIEW-DECIDE-01
 */
import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BoardTask } from '../../lib/board';
import { HOLD_MS, __resetDecisions } from '../../state/cardDecisions';
import { useCardDecision } from './useCardDecision';

const delivered = {
  id: 't1', projectId: 'p1', text: 'Export the orders', status: 'review', archived: false,
  reviewPlace: { section: 'you', reason: { key: 'board.review.ask.approve', vars: {} } },
} as unknown as BoardTask;

type Decision = ReturnType<typeof useCardDecision>;

/** Hands what the hook answers to the test: a render may call a prop, not reassign an outer variable. */
function Probe({ task, read }: { task: BoardTask; read: (decision: Decision) => void }) {
  const noop = () => {};
  read(useCardDecision(task, {
    asked: '', change: 'One sheet, one row per order.', comment: null, usable: [], buttons: 'all', replying: false,
    onReplying: noop, onDone: noop, onError: noop, onLanding: noop, decision: undefined, height: () => undefined,
  }));
  return null;
}

function answersOf(task: BoardTask) {
  let out: Decision | undefined;
  renderToStaticMarkup(<Probe task={task} read={(decision) => { out = decision; }} />);
  return out!.answers;
}

describe('«Approve» on a card', () => {
  let sent: Array<{ url: string; method?: string; body: unknown }> = [];
  let fetched: { mockRestore(): void };
  beforeEach(() => {
    jest.useFakeTimers();
    __resetDecisions();
    sent = [];
    fetched = spyOn(globalThis, 'fetch').mockImplementation((async (url: unknown, init?: RequestInit) => {
      sent.push({ url: String(url), method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : null });
      return Response.json(delivered);
    }) as typeof fetch);
  });
  afterEach(() => { __resetDecisions(); fetched.mockRestore(); jest.useRealTimers(); });

  test('waits the pause, then asks the review route to approve', async () => {
    answersOf(delivered).find((a) => a.id === 'approve')!.onPick();
    jest.advanceTimersByTime(HOLD_MS - 1);
    expect(sent).toEqual([]);
    jest.advanceTimersByTime(1);
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(sent.map((r) => [r.method, r.url.replace(/^.*\/api\//, '/api/'), r.body])).toEqual([['POST', '/api/boards/p1/tasks/t1/review', { decision: 'approve', force: false }]]);
  });
});
