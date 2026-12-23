import { commentAuthorLabel } from '../../../../shared/comment-author';
import { parseQuestionBlock, type TaskComment } from '../../lib/board';

/**
 * The comment saved when a person answers a question of the card is the bare
 * text of the option. Read in the thread it said «Rilancialo da solo» with no
 * hint of what was asked. When a person's comment comes straight after a
 * question block and is one of its options, this returns the pair to draw as
 * «question -> choice»; otherwise null (a free note stays a bubble).
 */
export function answeredQuestionOf(
  previous: Pick<TaskComment, 'content'> | null,
  comment: Pick<TaskComment, 'content' | 'author' | 'quiet'>,
): { question: string; answer: string } | null {
  if (!previous || comment.quiet || commentAuthorLabel(comment.author).kind !== 'user') return null;
  const block = parseQuestionBlock(previous.content);
  if (!block) return null;
  const answer = comment.content.trim();
  if (!block.options.some((o) => o.trim() === answer)) return null;
  return { question: block.question, answer };
}
