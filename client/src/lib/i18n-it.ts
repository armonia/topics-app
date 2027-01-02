/**
 * client/src/lib/i18n-it.ts - the ITALIAN catalogue, in its own module.
 *
 * The English one moved out first, for bundle size (`i18n-en.ts` explains it).
 * This one moved for the other reason: it is EAGER and stays eager - a static
 * import, same bytes on first paint - but at ~1.900 lines inside `i18n.ts` it
 * made that file the place every branch had to meet. `check:bloat` caught it
 * four lines over its ceiling and the growth was thirty legitimate keys from
 * one landed feature: nothing to remove, so the file had to stop being two
 * things at once. `i18n.ts` is now the machinery (`t`, `interpolate`,
 * `resolveLocale`, `ensureLocaleLoaded`); the two catalogues are symmetric
 * modules beside it.
 *
 * Keys are `surface.thing`, and the surface is the one in the INTERFACE, not
 * the file: whoever asks "where is this text" starts from what they can see.
 */
import type { Dict } from './i18n-types';
import SPEND_IT from './i18n-spend-it';
import CHAT_IT from './i18n-chat-it';
import CHAT_MOVE_IT from './i18n-chat-move-it';
import DIALOGS_IT from './i18n-dialogs-it'; import SURFACES_IT from './i18n-surfaces-it';
import FIND_IT from './i18n-find-it'; import SESSION_DEFAULTS_IT from './i18n-session-defaults-it';
import ATTENTION_IT from './i18n-attention-it';
import PROCESSES_IT from './i18n-processes-it';
import IDENTITY_IT from './i18n-identity-it';
import COLUMN_IT from './i18n-column-it';
import APP_CONVERSATION_IT from './i18n-app-conversation-it';
import APP_SHELL_IT from './i18n-app-shell-it';
import APP_WORKSPACE_IT from './i18n-app-workspace-it';
import APP_BOARD_IT from './i18n-app-board-it';
import APP_AGENTS_IT from './i18n-app-agents-it';

const IT: Dict = {
  ...SPEND_IT,
  ...CHAT_IT,
  ...CHAT_MOVE_IT,
  ...DIALOGS_IT,
  ...SURFACES_IT,
  ...FIND_IT, ...SESSION_DEFAULTS_IT,
  ...ATTENTION_IT,
  ...PROCESSES_IT,
  ...IDENTITY_IT,
  ...COLUMN_IT,
  ...APP_CONVERSATION_IT,
  ...APP_SHELL_IT,
  ...APP_WORKSPACE_IT,
  ...APP_BOARD_IT,
  ...APP_AGENTS_IT,
  // Said by three browser screens that stay as they were: kept with the entry's words.
  'cobrowse.frameUnavailable': 'Contenuto di {host}',
  'cobrowse.frameUseMac': 'Usa sul Mac',
  'browser.load.opening': 'Apro {target}…',
  'browser.load.silent': 'Nessuna risposta da {seconds} s',
  'browser.parked.checking': 'Controllo…',
  'browser.parked.retry': 'Riprova',
};


/**
 * Only Italian is here. English is fetched on demand by `ensureLocaleLoaded`
 * (see `i18n-en.ts` for why), so this map starts with one entry and grows to
 * two the first time somebody asks for English.
 */
export default IT;
