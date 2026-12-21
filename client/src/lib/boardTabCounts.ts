/**
 * boardTabCounts — quanti task ci sono, per stato, dietro una tab «Board».
 *
 * L'aritmetica sta QUI, fuori dal disegno, per la stessa ragione per cui ci sta
 * quella della riga di sidebar: è la parte che si può verificare senza montare
 * niente, e le due superfici che la usano — la riga «Board» in sidebar e la tab
 * — devono contare allo STESSO modo o la stessa board dice due numeri diversi
 * in due punti dello schermo.
 */
import { isAgentWorking } from '../../../shared/board-base';
import type { BoardTask, TaskStatus } from './board';

/**
 * Gli stati che una tab riassume: chi aspetta te, e chi sta lavorando.
 *
 * DUE, non cinque, ed è la stessa scelta già fatta per la riga di sidebar
 * (`SUMMARY_STATUSES` viveva là, ora vive qui perché ora ha due lettori): «i
 * primi devono essere quelli che cambiano una decisione». `backlog` e `todo`
 * sono una coda — saperne il numero non fa fare niente di diverso — e `done` è
 * lavoro chiuso: la board si annuncia per il lavoro APERTO.
 *
 * L'ordine è anche quello in cui si rinuncia quando lo spazio finisce: si perde
 * «in corso», mai «review».
 */
export const SUMMARY_STATUSES: readonly TaskStatus[] = ['review', 'in_progress'];

export interface StatusCount {
  status: TaskStatus;
  n: number;
}

/**
 * I conteggi da mostrare, nell'ordine di `SUMMARY_STATUSES` e SENZA gli zeri.
 *
 * Uno zero non è un'informazione che vale un glifo: «review 0» accanto a «in
 * corso 3» si legge come una colonna vuota da guardare, e su una tab larga
 * 150px occupa il posto del numero che invece conta. Chi non ha lavoro aperto
 * semplicemente non compare — e una board senza niente aperto non mostra nulla,
 * cioè torna esattamente com'era prima.
 *
 * `projectId` restringe il conto alla board di UN progetto (la tab `kanban`);
 * omesso, conta tutto (la tab `board`, che è la board generale).
 */
export function boardTabCounts(
  tasks: readonly BoardTask[] | null | undefined,
  /** One board, or several (a parent plus the projects merged into it). */
  projectId?: string | readonly string[] | null,
): StatusCount[] {
  const out: StatusCount[] = [];
  for (const status of SUMMARY_STATUSES) {
    let n = 0;
    for (const t of tasks ?? []) {
      if (projectId && !(typeof projectId === 'string' ? t.projectId === projectId : projectId.includes(t.projectId))) continue;
      if (status === 'review') n += reviewWaitingOf(t);
      else if (t.status === status) n++;
    }
    if (n > 0) out.push({ status, n });
  }
  return out;
}

/**
 * What one feed card adds to «review»: itself when it waits on a person
 * (the server's `waitOnPerson`, the CI column left out), plus its steps that do
 * (`subtaskReviewCount`, from the server). The feed holds roots only, and a
 * step in review under a parent in backlog was in the Plan's count and in no
 * column's: the Kanban said 3 where the Plan said 8.
 */
export function reviewWaitingOf(t: Pick<BoardTask, 'status' | 'waitOnPerson' | 'subtaskReviewCount'>): number {
  return (t.status === 'review' && t.waitOnPerson ? 1 : 0) + (t.subtaskReviewCount ?? 0);
}

/**
 * The Board row's counts in the sidebar: the lit cards of every board (ATTN-16:
 * review, parked, a wait mid-turn, from the attention state) on the review
 * glyph, which is the slot that says «waits for you», and the cards in progress
 * as they are. Same order and same rule on the zeros as `boardTabCounts`.
 */
export function boardRowCounts(
  byStatus: Partial<Record<TaskStatus, readonly BoardTask[]>> | undefined,
  lit: number,
): StatusCount[] {
  return SUMMARY_STATUSES
    .map((status) => ({ status, n: status === 'review' ? lit : byStatus?.[status]?.length ?? 0 }))
    .filter((c) => c.n > 0);
}

/**
 * THE THREE NUMBERS OF A BOARD, one per state of work (`loaderState.ts`,
 * `statusVisual.ts`), on the tab, the global tile and a project's sub-tab:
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

type WorkCard = Pick<BoardTask, 'status' | 'dispatchState' | 'checksState' | 'waitOnPerson'>;

/** Whether one card works, waits on something that is not you, or neither. */
export function cardWorkKind(t: WorkCard): 'working' | 'pending' | null {
  if (t.status === 'todo') return t.dispatchState === 'waiting' ? 'pending' : null;
  const agent = isAgentWorking(t.dispatchState);
  if (t.status === 'in_progress' && agent) return 'working';
  // The CI phase is a review card that does not wait on a person (`waitOnPerson`).
  const pastAgent = t.status === 'in_progress' || (t.status === 'review' && !t.waitOnPerson);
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
