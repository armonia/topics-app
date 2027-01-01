/** Imported by every module that says one of these words, so none can show a bare key. `i18n-lazy-words.test.ts` holds the rule. */
import { addCatalogue } from './i18n';
import SUGGEST_IT from './i18n-suggest-it';

addCatalogue('it', SUGGEST_IT);
