/** The chunk of `toolWords.ts`: the phrase book, the reader of commands and the words of both languages. Imported only from there. */
import { addCatalogue } from './i18n';
import DOING_EN from './i18n-doing-en';
import DOING_IT from './i18n-doing-it';

addCatalogue('it', DOING_IT);
addCatalogue('en', DOING_EN);

export { toolPhrase } from '../../../shared/tool-phrase';
