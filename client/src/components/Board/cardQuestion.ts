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
