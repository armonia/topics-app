/**
 * THE BOARD TAB AND THE BOARD ROW DRAW THE BOARD'S OWN NUMBERS (ATTN-16).
 *
 * These tests mount the two surfaces that must draw them, the board tab and the
 * sidebar's Board row, with an attention state that says something else: a
 * closed card still lit, a card that waits with no lit row.
 *
 * @covers ATTN-16
 */
import { test, expect, beforeEach } from 'bun:test';
import { mount } from '../../test/reactHarness';
import { attentionActions, useAttentionStore } from '../../state/attention';
import { BoardTileBadge } from '../Sidebar/BoardTileCounts';
import { setBoardTasks, __resetBoardTasks } from '../../lib/boardTasksStore';
import { TabSlot } from './TabSlot';
import { PendingActionProvider } from '../../contexts/PendingActionContext';
import type { BoardTask } from '../../lib/board';

const row = (id: string, reason: string) => ({
  subject: `task:${id}`, state: 'needs-you', reason, outcome: null, detail: null, since: '2026-10-03T10:00:00.000Z',
  epoch: 1, seenEpoch: 0, lit: true, unread: 0, turnUnseen: false, lastTurnAt: null, background: [],
});

// The harness renders on the server, which reads zustand's initial state: point it at the live one.
(useAttentionStore as unknown as { getInitialState: unknown }).getInitialState = useAttentionStore.getState;

const tasks = [
  { id: 'r1', projectId: 'p1', status: 'review', text: 'Review me', waitOnPerson: { reason: 'review' }, humanAsk: 'Is the new page right?', humanAskClass: 'visual' },
  { id: 'w1', projectId: 'p1', status: 'backlog', text: 'Which plan do we buy?', waitOnPerson: { reason: 'waits' }, humanAsk: 'Which of the plans do we buy?', humanAskClass: 'visual' },
  { id: 'd1', projectId: 'p1', status: 'done', text: 'Closed, its row still lit' },
  { id: 'a1', projectId: 'p1', status: 'in_progress', dispatchState: 'working', text: 'An agent is on it' },
  { id: 'q1', projectId: 'p1', status: 'in_progress', dispatchState: 'queued', text: 'In line' },
] as unknown as BoardTask[];
const lit = [row('r1', 'review'), row('d1', 'review')];

beforeEach(() => { attentionActions.reset(); __resetBoardTasks(); });

/** The amber and the blue number of a mounted surface. */
function numbers(ui: Parameters<typeof mount>[0], prefix: string): (string | null)[] {
  const h = mount(ui);
  const read = ['count-review', 'count-in_progress'].map((id) => h.last().hosts.find((n) => n.props['data-testid'] === `${prefix}-${id}`));
  h.unmount();
  return read.map((n) => (n ? String(n.props['data-notification-count'] ?? n.props['data-count']) : null));
}
const tab = () => numbers(<PendingActionProvider><TabSlot paneId="__board__" type={'board' as never} label="Board" freeze={null} attention={0} onFill={false} closable={false} onClose={() => {}} /></PendingActionProvider>, 'tab-board');
const tile = () => numbers(<BoardTileBadge className="" />, 'board');

test('the tab and the row say the cards that wait on the board, not the lit rows, and the agents at work now', () => {
  attentionActions.applyInit(lit);
  setBoardTasks(tasks);
  expect(tab()).toEqual(['2', '1']);
  expect(tile()[0]).toBe('2');
});

test('the card is closed: one is left, whatever its row still says', () => {
  attentionActions.applyInit(lit);
  setBoardTasks(tasks.map((t) => (t.id === 'r1' ? { ...t, status: 'done' as const } : t)));
  expect([tab()[0], tile()[0]]).toEqual(['1', '1']);
});
