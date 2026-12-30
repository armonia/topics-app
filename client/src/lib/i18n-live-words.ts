/** Imported by every module that says one of these words, so none can show a bare key. `i18n-lazy-words.test.ts` holds the rule. */
import { addCatalogue } from './i18n';
import LIVE_EN from './i18n-live-en';
import LIVE_IT from './i18n-live-it';

addCatalogue('it', LIVE_IT);
addCatalogue('en', LIVE_EN);
