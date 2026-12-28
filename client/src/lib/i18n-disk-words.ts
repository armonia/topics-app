/** Imported by every module that says one of these words, so none can show a bare key. `i18n-lazy-words.test.ts` holds the rule. */
import { addCatalogue } from './i18n';
import DISK_IT from './i18n-disk-it';
import DISK_EN from './i18n-disk-en';

addCatalogue('it', DISK_IT);
addCatalogue('en', DISK_EN);
