/**
 * client/src/lib/i18n-task-model-it.ts - strings of the Worktree settings row
 * that picks the model for sub-agents inside a board task.
 *
 * A leaf like `i18n-find-it.ts`: it takes its type from `i18n-types.ts`.
 */
import type { Dict } from './i18n-types';

const TASK_MODEL_IT: Dict = {
  'worktrees.taskModel': 'Modello per i sub-agenti di una card',
  'worktrees.taskModel.hint': 'Vince sul profilo per ogni sub-agente dentro una card (non una chat che guardi dal vivo). Un modello esplicito nella chiamata resta sopra.',
  'worktrees.taskModel.profile': 'Decide il profilo',
};

export default TASK_MODEL_IT;
