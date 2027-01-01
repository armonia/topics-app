/** What makes several queued messages ONE send (`claimBatch` in `chatQueue.ts`). */
import type { SendMessageOptions } from '../hooks/useChat';
import type { MediaSizes } from '../../../shared/media-sizes';
import type { QueuedTurn } from './chatQueue';

/** Two turns merge only if they would leave with the same request. */
export function sameOptions(a?: SendMessageOptions, b?: SendMessageOptions): boolean {
  return !!a?.fastMode === !!b?.fastMode
    && !!a?.retry === !!b?.retry
    && (a?.provider ?? null) === (b?.provider ?? null)
    && (a?.model ?? null) === (b?.model ?? null);
}

/**
 * A blank line between one piece and the next: the chat's markdown (and the
 * model) already read it as separate paragraphs, with no header nobody wrote.
 */
export const BATCH_SEPARATOR = '\n\n';

/**
 * The batch as ONE turn: joined text, the head's options (equal by construction).
 * The sizes of the attached pictures are not an option of the turn: each message
 * brings its own, and the one bubble of the batch draws them all.
 */
export function mergeBatch(batch: QueuedTurn[]): { content: string; options?: SendMessageOptions } {
  const mediaSizes = batch.reduce<MediaSizes | undefined>((all, i) => (i.options?.mediaSizes ? { ...all, ...i.options.mediaSizes } : all), undefined);
  const head = batch[0]?.options;
  return {
    content: batch.map(i => i.content).join(BATCH_SEPARATOR),
    options: mediaSizes ? { ...head, mediaSizes } : head,
  };
}
