/**
 * client/src/lib/i18n-session-defaults-en.ts - strings of the default session
 * profile, in Settings and in a project's menu.
 *
 * A leaf like `i18n-task-model-en.ts`: it takes its type from `i18n-types.ts`.
 */
import type { Dict } from './i18n-types';

const SESSION_DEFAULTS_EN: Dict = {
  'sessionDefaults.title': 'Default profile',
  'sessionDefaults.hint': 'Where a new session starts from. A chat that picks something else keeps its own choice.',
  'sessionDefaults.projectHint': 'Applies to new sessions of this project, over the global profile.',
  'sessionDefaults.provider': 'Engine',
  'sessionDefaults.model': 'Model',
  'sessionDefaults.effort': 'Effort',
  'sessionDefaults.fast': 'Fast',
  'sessionDefaults.fast.hint': 'New sessions start with Fast on.',
  'sessionDefaults.subagent': 'Delegation',
  'sessionDefaults.subagent.hint': 'Model of the sub-agents a session launches. An explicit model on the call still wins.',
  'sessionDefaults.auto': 'The engine decides',
  'sessionDefaults.profile': 'Let the profile decide',
  'sessionDefaults.on': 'On',
  'sessionDefaults.off': 'Off',
  'sessionDefaults.follows': 'Follows global: {value}',
  'sessionDefaults.saveFailed': 'Could not save.',
};

export default SESSION_DEFAULTS_EN;
