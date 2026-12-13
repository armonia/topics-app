/**
 * client/src/lib/i18n-task-model-en.ts - strings of the Worktree settings row
 * that picks the model for sub-agents inside a board task.
 *
 * A leaf like `i18n-find-en.ts`: it takes its type from `i18n-types.ts`.
 */
import type { Dict } from './i18n-types';

const TASK_MODEL_EN: Dict = {
  'worktrees.taskModel': 'Model for a card’s sub-agents',
  'worktrees.taskModel.hint': 'Overrides the profile for every sub-agent spawned inside a board task (not a human-watched chat). An explicit model on the call still wins.',
  'worktrees.taskModel.profile': 'Let the profile decide',
};

export default TASK_MODEL_EN;
