import { STATUS_CHIP } from './statusVisual';

/**
 * THE ANSWER AN AGENT RECOMMENDS LOOKS THE SAME WHEREVER A PERSON ANSWERS: first, and green. The board's card, the bell,
 * the questions pinned over the composer and the panel of a stopped agent all take it from here.
 */

/** The button of the recommended answer. */
export const RECOMMENDED_VARIANT = 'confirm';
/** The word beside it, where an answer is a line to tick and not a button. */
export const RECOMMENDED_CHIP = STATUS_CHIP.ok;

/** The recommended answer first, the others in the order they were asked. */
export function recommendedFirst<T>(options: readonly T[], isRecommended: (option: T) => boolean): T[] {
  const at = options.findIndex(isRecommended);
  return at <= 0 ? [...options] : [options[at]!, ...options.slice(0, at), ...options.slice(at + 1)];
}
