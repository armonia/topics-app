import { hasPlanApproveOption, isLandActionLabel, isPublishActionLabel } from '../../../../shared/board';
import { askClassOfText } from '../../../../shared/ask-class';
import { CONFIRM_LABEL } from '../../../../shared/outbound-confirm';
import { isConsentClass } from '../../lib/answerKeys';
import type { BoardTask } from '../../lib/board';
import type { OpenQuestion } from '../../types';

/**
 * A question of a card (a comment with options, the review ask) in the shape
 * the chat deck draws, so both surfaces answer through the same component.
 * `markFirst` tags the first option as the recommended one (the review ask);
 * the quick replies keep their plain words.
 */
export function cardQuestion(id: string, question: string, options: readonly string[], markFirst = false): OpenQuestion {
  return {
    id,
    topicId: '',
    question,
    createdAt: '',
    options: options.map((label, i) => ({ label, recommended: markFirst && i === 0 })),
  };
}

/**
 * Answering commits the person: the class says so, the card's own or the one a
 * question of a chat brought in its text, or an option approves a plan, lands
 * the work or confirms a send.
 */
export function cardConsent(task: Pick<BoardTask, 'humanAskClass'>, options: readonly string[], question: string | null | undefined): boolean {
  return isConsentClass(task.humanAskClass) || isConsentClass(askClassOfText(question)) || hasPlanApproveOption(options)
    || options.some((o) => isLandActionLabel(o) || isPublishActionLabel(o) || o.trim() === CONFIRM_LABEL);
}
