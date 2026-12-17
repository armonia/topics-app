import type { Topic } from '../types';
import type { TopicChangesGit } from '../../../shared/topic-changes';

/**
 * What the strip's summary is measured against: the worktree's base branch, or
 * the start of the turn when the topic writes in the project's own folder.
 * `null` base on a worktree (git named none) falls back to the turn too.
 */
export function changesBaseFor(
  topic: Pick<Topic, 'worktreeId'>,
  git: TopicChangesGit | null,
): { kind: 'branch'; branch: string; base: string } | { kind: 'turn' } {
  if (topic.worktreeId && git?.base) return { kind: 'branch', branch: git.branch, base: git.base };
  return { kind: 'turn' };
}
