/** English words of the board settings' fields: command lists, agent rules and their help. */
import type { Dict } from './i18n-types';

const BOARD_SETTINGS_EN: Dict = {
  'board.settings.oneCmdPerLine': '(one command per line)',
  'board.settings.explain': 'Explain "{name}"',
  'board.settings.autonomy.name': 'Card autonomy',
  'board.settings.saveOnBlur': 'Saves when you leave the field (or ⌘↵).',
  'board.settings.kickoffRules': 'Rules for the agents',
  'board.settings.kickoffRulesHint': '(one per line)',
  'board.settings.kickoffRulesTitle': 'Added to the instructions of every agent this board starts. Empty = only the generic ones.',
};

export default BOARD_SETTINGS_EN;
