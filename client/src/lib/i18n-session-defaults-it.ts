/**
 * client/src/lib/i18n-session-defaults-it.ts - strings of the default session
 * profile, in Settings and in a project's menu.
 *
 * A leaf like `i18n-task-model-it.ts`: it takes its type from `i18n-types.ts`.
 */
import type { Dict } from './i18n-types';

const SESSION_DEFAULTS_IT: Dict = {
  'sessionDefaults.title': 'Profilo predefinito',
  'sessionDefaults.hint': 'Da dove parte una sessione nuova. Una chat che sceglie altro tiene la sua scelta.',
  'sessionDefaults.projectHint': 'Vale per le sessioni nuove di questo progetto, sopra il profilo globale.',
  'sessionDefaults.provider': 'Motore',
  'sessionDefaults.model': 'Modello',
  'sessionDefaults.effort': 'Effort',
  'sessionDefaults.fast': 'Fast',
  'sessionDefaults.fast.hint': 'Le sessioni nuove partono con Fast acceso.',
  'sessionDefaults.subagent': 'Delega',
  'sessionDefaults.subagent.hint': 'Modello dei sotto-agenti lanciati da una sessione. Un modello esplicito nella chiamata resta sopra.',
  'sessionDefaults.auto': 'Lo sceglie il motore',
  'sessionDefaults.profile': 'Decide il profilo',
  'sessionDefaults.on': 'Acceso',
  'sessionDefaults.off': 'Spento',
  'sessionDefaults.follows': 'Segue il globale: {value}',
  'sessionDefaults.saveFailed': 'Salvataggio non riuscito.',
};

export default SESSION_DEFAULTS_IT;
