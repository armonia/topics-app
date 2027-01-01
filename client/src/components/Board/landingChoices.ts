import '../../lib/i18n-board-words';
import type { BoardTask, UpdateTaskBody } from '../../lib/board';
import { landingOf, type AutoMergeIntent } from '../../../../shared/step-owners';
import { reviewPlaceOf } from '../../lib/reviewPlace';

export type Landing = Pick<BoardTask, 'status'> & Partial<Pick<BoardTask, 'archived' | 'reviewPlace' | 'autoMergeIntent' | 'ownership'>>;

/** Will this card's work land with nobody asked? Not said of a card that is asking now, whatever its rule. */
export function landsAlone(task: Landing): boolean {
  if (task.archived || (task.status !== 'todo' && task.status !== 'in_progress' && task.status !== 'review')) return false;
  if (reviewPlaceOf(task)?.section === 'you') return false;
  return landingOf({ autoMergeIntent: task.autoMergeIntent ?? 'board', ownership: task.ownership }) === 'alone';
}

export interface LandingChoice { value: NonNullable<UpdateTaskBody['autoMergeIntent']>; label: string; checked: boolean }

/**
 * «Lands on its own», the three answers, the same wherever they are offered. Following the board says what that means
 * for this card now. «Ask first» is not a fourth: it waits for the same yes as «no», and a card that carries it
 * shows that answer checked.
 */
export function landingChoices(task: Landing, tr: (key: string) => string): LandingChoice[] {
  const now: AutoMergeIntent = task.autoMergeIntent ?? 'board';
  const followed = landingOf({ autoMergeIntent: 'board', ownership: task.ownership }) === 'alone';
  return [
    { value: 'board', label: tr(followed ? 'board.landing.asBoardYes' : 'board.landing.asBoardNo'), checked: now === 'board' },
    { value: 'yes', label: tr('board.landing.yes'), checked: now === 'yes' },
    { value: 'no', label: tr('board.landing.afterMyYes'), checked: now === 'no' || now === 'ai_ask' },
  ];
}
