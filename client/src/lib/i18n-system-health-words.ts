/** Imported by every module that says one of these words, so none can show a bare key. `i18n-lazy-words.test.ts` holds the rule. */
import { addCatalogue } from './i18n';
import SYSTEM_HEALTH_EN from './i18n-system-health-en';
import SYSTEM_HEALTH_IT from './i18n-system-health-it';

addCatalogue('it', SYSTEM_HEALTH_IT);
addCatalogue('en', SYSTEM_HEALTH_EN);
