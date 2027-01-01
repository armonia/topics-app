/** Import this beside any use of `chat.standing`, `chat.now`, `chat.work` and `chat.closeWait`: the words come in before the first render that reads them. */
import { addCatalogue } from './i18n';
import CHAT_WORK_EN from './i18n-chat-work-en';
import CHAT_WORK_IT from './i18n-chat-work-it';

addCatalogue('it', CHAT_WORK_IT);
addCatalogue('en', CHAT_WORK_EN);
