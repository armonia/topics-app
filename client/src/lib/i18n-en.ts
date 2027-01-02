/**
 * client/src/lib/i18n-en.ts — the ENGLISH catalogue, in its own module so it is
 * not in the eager bundle.
 *
 * It used to live beside the Italian one in `i18n.ts`, which every screen
 * imports, so both languages shipped to everyone on first paint. The default
 * locale is Italian (`FALLBACK_LOCALE`, and `resolveLocale` deliberately does
 * not read the browser), so for almost every session these ~880 lines were
 * downloaded, parsed and never read. On 2026-08-15 that pushed the eager entry
 * 55 KB raw / 17 KB gzip past its budget and `check:bundle` said so.
 *
 * It is loaded on demand by `ensureLocaleLoaded('en')` the first time anything
 * asks for English. Until it lands `t()` answers in Italian, which is exactly
 * what it already did for a key the English catalogue was missing, so the
 * degraded state is one the app was always able to be in.
 */
import type { Dict } from './i18n-types';
import BOARD_SETTINGS_EN from './i18n-board-settings-en';
import SPEND_EN from './i18n-spend-en';
import CHAT_EN from './i18n-chat-en';
import CHAT_MOVE_EN from './i18n-chat-move-en';
import DIALOGS_EN from './i18n-dialogs-en'; import SURFACES_EN from './i18n-surfaces-en';
import FIND_EN from './i18n-find-en';
import SESSION_DEFAULTS_EN from './i18n-session-defaults-en';
import ATTENTION_EN from './i18n-attention-en';
import PROCESSES_EN from './i18n-processes-en';
import IDENTITY_EN from './i18n-identity-en';
import COLUMN_EN from './i18n-column-en';
import APP_CONVERSATION_EN from './i18n-app-conversation-en';
import APP_SHELL_EN from './i18n-app-shell-en';
import APP_WORKSPACE_EN from './i18n-app-workspace-en';
import APP_BOARD_EN from './i18n-app-board-en';
import APP_AGENTS_EN from './i18n-app-agents-en';
import LOCAL_WAITS_EN from './i18n-local-waits-en';
import SETTINGS_EN from './i18n-settings-en';
import CARD_EN from './i18n-card-en';
import CODE_EN from './i18n-code-en';
import FIRST_RUN_EN from './i18n-first-run-en';
import BOARD_VIEW_EN from './i18n-board-view-en';
import PERF_EN from './i18n-perf-en';
import SHARE_EN from './i18n-share-en';

const EN = {
  ...SPEND_EN,
  ...CHAT_EN,
  ...CHAT_MOVE_EN,
  ...DIALOGS_EN,
  ...SURFACES_EN,
  ...FIND_EN,
  ...SESSION_DEFAULTS_EN,
  ...ATTENTION_EN,
  ...PROCESSES_EN,
  ...IDENTITY_EN,
  ...COLUMN_EN,

  ...BOARD_SETTINGS_EN,
  ...APP_CONVERSATION_EN,
  ...APP_SHELL_EN,
  ...APP_WORKSPACE_EN,
  ...APP_BOARD_EN,
  ...APP_AGENTS_EN,
  ...LOCAL_WAITS_EN,
  ...SETTINGS_EN,
  ...CARD_EN,
  ...CODE_EN,
  ...FIRST_RUN_EN,
  ...BOARD_VIEW_EN,
  ...PERF_EN,
  ...SHARE_EN,
  // Said by three browser screens that stay as they were: kept with the entry's words.
  'cobrowse.frameUnavailable': 'Content from {host}',
  'cobrowse.frameUseMac': 'Use it on the Mac',
  'browser.load.opening': 'Opening {target}…',
  'browser.load.silent': 'No answer for {seconds}s',
  'browser.parked.checking': 'Checking…',
  'browser.parked.retry': 'Retry',
} satisfies Dict;

export default EN;
