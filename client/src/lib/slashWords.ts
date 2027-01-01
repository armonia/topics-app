/** Import this beside any use of the words of the slash commands: they come in before the first render that reads them. */
import { addCatalogue } from './i18n';
import CHAT_SLASH_EN from './i18n-chat-slash-en';
import CHAT_SLASH_IT from './i18n-chat-slash-it';

addCatalogue('it', CHAT_SLASH_IT);
addCatalogue('en', CHAT_SLASH_EN);
