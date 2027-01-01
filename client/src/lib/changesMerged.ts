import type { TopicChanges } from '../../../shared/topic-changes';
import type { BoardTask } from './board';

/** Whether a chat's files are in the main branch. `n`: how many are known not to be, when the others are not known. */
export type ChangesMerged = { state: 'merged' | 'toMerge' } | { state: 'someToMerge'; n: number };

/**
 * Said only from what is on record: the landing audit of the card the files came
 * from, else the files git still holds uncommitted. Nothing uncommitted proves
 * nothing (a commit can sit on a branch, a file can be ignored), so it is not said.
 */
export function changesMerged(changes: TopicChanges | null, landing: BoardTask['landingState'] | undefined): ChangesMerged | null {
  if (!changes?.files.length) return null;
  if (changes.taskId) return landing === 'landed' ? { state: 'merged' } : landing === 'unlanded' ? { state: 'toMerge' } : null;
  const dirty = changes.git?.dirty ?? 0;
  if (dirty === 0) return null;
  return dirty >= changes.files.length ? { state: 'toMerge' } : { state: 'someToMerge', n: dirty };
}
