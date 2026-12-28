/**
 * boardTabCounts: how much work sits behind a «Board» tab, by state of work.
 *
 * The arithmetic lives HERE, out of the drawing: it is the part that can be
 * checked without mounting anything, and the surfaces that use it (the tab,
 * the sidebar's Board tile, a project's board chip) must count the SAME way
 * or one board says two numbers in two places on the screen.
 */
import { isAgentWorking } from '../../../shared/board-base';
import { cardWaitsOnPerson } from '../../../shared/review-place-field';
import type { BoardTask } from './board';

/**
 * THE THREE NUMBERS OF A BOARD, one per state of work (`loaderState.ts`,
 * `statusVisual.ts`), on the tab, the global tile and a project's board chip:
 *
 *   needsYou  the lit cards (ATTN-16: review, parked, a wait mid-turn): amber,
 *             the "your turn" mark, still
 *   working   a card in progress (its agent at work, or no wait known): the working loader
 *   pending   a card waiting on something that is not you: in Todo deferred on
 *             a condition (`dispatch_state = waiting`), or past its agent and
 *             waiting on its checks (`checks_state = running`): the pending
 *             loader. The land queue is not here: the global feed drops
 *             its land intent (`FEED_OMITTED_TASK_FIELDS`), so no count can read it
 *
 * Order is the order of what you would act on first; zeros are left out, so a
 * board with nothing open shows nothing.
 */
export type WorkCountKind = 'needsYou' | 'working' | 'pending';

export interface WorkCount {
  kind: WorkCountKind;
  n: number;
}

export const WORK_COUNT_ORDER: readonly WorkCountKind[] = ['needsYou', 'working', 'pending'];

type WorkCard = Pick<BoardTask, 'status' | 'dispatchState' | 'checksState' | 'waitOnPerson' | 'reviewPlace'>;

/** Whether one card works, waits on something that is not you, or neither. */
export function cardWorkKind(t: WorkCard): 'working' | 'pending' | null {
  if (t.status === 'todo') return t.dispatchState === 'waiting' ? 'pending' : null;
  const agent = isAgentWorking(t.dispatchState);
  if (t.status === 'in_progress' && agent) return 'working';
  // The CI phase is a review card that does not wait on a person (`cardWaitsOnPerson`).
  const pastAgent = t.status === 'in_progress' || (t.status === 'review' && !cardWaitsOnPerson(t));
  if (pastAgent && !agent && t.checksState === 'running') return 'pending';
  // In progress with no wait known: the column says it is being worked on, and
  // a card does not sit there without an agent for long (`boardOrder` refuses
  // the move by hand). Counted as work, as the column always was.
  return t.status === 'in_progress' ? 'working' : null;
}

/**
 * The three numbers for a board. `lit` is the needs-you count from the
 * attention state (the caller's rollup, as the inbox counts it); `projectId`
 * restricts working and pending to one board (or a parent and its merged
 * projects), omitted it counts every board.
 */
export function boardWorkCounts(
  tasks: readonly (WorkCard & Pick<BoardTask, 'projectId'>)[] | null | undefined,
  projectId: string | readonly string[] | null | undefined,
  lit: number,
): WorkCount[] {
  let working = 0;
  let pending = 0;
  for (const t of tasks ?? []) {
    if (projectId && !(typeof projectId === 'string' ? t.projectId === projectId : projectId.includes(t.projectId))) continue;
    const kind = cardWorkKind(t);
    if (kind === 'working') working++;
    else if (kind === 'pending') pending++;
  }
  const n: Record<WorkCountKind, number> = { needsYou: lit, working, pending };
  return WORK_COUNT_ORDER.map((kind) => ({ kind, n: n[kind] })).filter((c) => c.n > 0);
}
