/** Imported by every module that says one of these words, so none can show a bare key. `i18n-lazy-words.test.ts` holds the rule. */
import { addCatalogue } from './i18n';
import SURFACE_EN from './i18n-surface-en';
import SURFACE_IT from './i18n-surface-it';

addCatalogue('it', SURFACE_IT);
addCatalogue('en', SURFACE_EN);
