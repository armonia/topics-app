/**
 * boardTabCounts: how a card stands, and how many cards of a board stand so.
 *
 * ONE RULE (`cardStanding`) for every surface that says a number or a colour of
 * a card: the squares of the board and their legend (`cardTone`), the sidebar's
 * Board tile, the board tab, a project's board chip, the new tab page. Before,
 * the tile read the lit rows of the attention state: closed cards stayed in it,
 * cards that waited outside Review were missing, and one screen said two numbers.
 */
import { isAgentWorking } from '../../../shared/board-base';
import { trayLitGroups, trayLitReason, type TrayGroup } from '../../../shared/tray-board';
import { whyNotPerson } from './personWait';
import { waitsOnPerson } from './waitsOnPerson';
import type { BoardTask } from './board';

/**
 * THE THREE NUMBERS OF A BOARD, one per way a card stands (`loaderState.ts`,
 * `statusVisual.ts`). A card is in ONE of them, never in two:
 *
 *   needsYou  it waits for the person (`waitsOnPerson`, the board's own filter), even
 *             with its agent still on it, or its agent is stopped on their yes: amber, still
 *   working   an agent is on it now: the working loader
 *   pending   it waits on something that is not you: in Todo deferred on a
 *             condition (`dispatch_state = waiting`), or past its agent and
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

export type StandingCard = Pick<BoardTask, 'status' | 'archived' | 'dispatchState' | 'waitOnPerson' | 'reviewPlace'>
  // What says whose the wait is (`whyNotPerson`): the feed sends them all.
  & Partial<Pick<BoardTask, 'answeredHere' | 'checksState' | 'workHeld' | 'createdBy' | 'humanAsk' | 'humanAskAuthor' | 'humanAskClass' | 'humanAskKind' | 'openQuestions' | 'unclearUntil' | 'recentComments' | 'updatedAt' | 'reviewAt'>>;

/** How one card stands, or null: closed, archived, or still with nobody on it (a queue is not work). */
export function cardStanding(t: StandingCard): WorkCountKind | null {
  if (t.status === 'done' || t.archived || t.answeredHere) return null;
  if (waitsOnPerson(t) && whyNotPerson(t as BoardTask, Date.now()) === null) return 'needsYou';
  if (t.status !== 'review' && (t.dispatchState === 'starting' || t.dispatchState === 'working')) return 'working';
  if (t.status === 'todo') return t.dispatchState === 'waiting' ? 'pending' : null;
  // In review without waiting on a person is the CI phase.
  const pastAgent = (t.status === 'in_progress' || t.status === 'review') && !isAgentWorking(t.dispatchState);
  return pastAgent && t.checksState === 'running' ? 'pending' : null;
}

/** How many of these cards wait for the person and how many are at work: the pill of a chat, of a project and of a folder. */
export function cardsStanding(cards: readonly StandingCard[]): { waiting: number; working: number } {
  const stand = cards.map(cardStanding);
  return { waiting: stand.filter((s) => s === 'needsYou').length, working: stand.filter((s) => s === 'working').length };
}

type CountedCard = StandingCard & Pick<BoardTask, 'projectId'>;

/** One board, several (a parent plus the projects merged into it), or none: every board. */
type Boards = string | readonly string[] | null | undefined;

/** The cards a board draws. `tasks` is the board's feed: a step is in it only when it has no open card to sit in. */
function cardsOn<T extends CountedCard>(tasks: readonly T[] | null | undefined, projectId: Boards): readonly T[] {
  return (tasks ?? []).filter((t) => !projectId || (typeof projectId === 'string' ? t.projectId === projectId : projectId.includes(t.projectId)));
}

/** The three numbers for a board, cards and not the things they ask. */
export function boardWorkCounts(tasks: readonly CountedCard[] | null | undefined, projectId: Boards): WorkCount[] {
  const n: Record<WorkCountKind, number> = { needsYou: 0, working: 0, pending: 0 };
  for (const t of cardsOn(tasks, projectId)) {
    const kind = cardStanding(t);
    if (kind) n[kind]++;
  }
  return WORK_COUNT_ORDER.map((kind) => ({ kind, n: n[kind] })).filter((c) => c.n > 0);
}

/** The cards behind the needs-you number, by why they wait: what the tab's tooltip says the number is made of. */
export function boardWaitGroups(tasks: readonly (CountedCard & Pick<BoardTask, 'id' | 'text'>)[] | null | undefined, projectId: Boards): TrayGroup[] {
  return trayLitGroups(cardsOn(tasks, projectId).filter((t) => cardStanding(t) === 'needsYou').map((t) => ({
    id: t.id, title: t.text, projectId: t.projectId, reason: trayLitReason(t.status === 'review' ? 'review' : t.waitOnPerson?.reason),
  })));
}
