/** Imported by every module that says one of these words, so none can show a bare key. `i18n-lazy-words.test.ts` holds the rule. */
import { addCatalogue } from './i18n';

addCatalogue('it', {
  'paneCommands.open': 'Comandi',
  'paneCommands.active': '{n} attivi',
});
addCatalogue('en', {
  'paneCommands.open': 'Commands',
  'paneCommands.active': '{n} active',
});
