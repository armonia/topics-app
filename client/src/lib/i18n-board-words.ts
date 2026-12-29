/** Imported by every module that says one of these words, so none can show a bare key. `i18n-lazy-words.test.ts` holds the rule. */
import { addCatalogue } from './i18n';
import BOARD_TOOLS_EN from './i18n-board-en';
import BOARD_TOOLS_IT from './i18n-board-it';

addCatalogue('it', BOARD_TOOLS_IT);
addCatalogue('en', BOARD_TOOLS_EN);
