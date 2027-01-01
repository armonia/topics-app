/** Imported by every module that says one of these words, so none can show a bare key. `i18n-lazy-words.test.ts` holds the rule. */
import { addCatalogue } from './i18n';
import DELETE_CHAT_EN from './i18n-delete-chat-en';
import DELETE_CHAT_IT from './i18n-delete-chat-it';

addCatalogue('it', DELETE_CHAT_IT);
addCatalogue('en', DELETE_CHAT_EN);
