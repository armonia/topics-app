import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import IT from './i18n-it';
import BELL_IT from './i18n-bell-it';
import BOARD_TOOLS_IT from './i18n-board-it';
import CARD_IT from './i18n-card-it';
import CODE_IT from './i18n-code-it';
import DISK_IT from './i18n-disk-it';
import FIRST_RUN_IT from './i18n-first-run-it';
import LIVE_IT from './i18n-live-it';
import LOCAL_WAITS_IT from './i18n-local-waits-it';
import MODALS_IT from './i18n-modals-it';
import PEOPLE_IT from './i18n-people-it';
import PERF_IT from './i18n-perf-it';
import SETTINGS_IT from './i18n-settings-it';
import SHARE_IT from './i18n-share-it';
import SURFACE_IT from './i18n-surface-it';
import DELETE_CHAT_IT from './i18n-delete-chat-it';
import SYSTEM_HEALTH_IT from './i18n-system-health-it';
import BROWSER_TAB_IT from './i18n-browser-tab-it';

/**
 * Words that left the entry travel with the modules that say them. One module
 * that says one without bringing it would print a bare key, only in the app and
 * only when it opens first: nothing else would notice, so the source is read.
 *
 * @covers I18N-01
 */
const SRC = join(import.meta.dir, '..');
const GROUPS = { settings: SETTINGS_IT, code: CODE_IT, 'first-run': FIRST_RUN_IT, board: BOARD_TOOLS_IT, bell: BELL_IT, card: CARD_IT, disk: DISK_IT, live: LIVE_IT,
  'local-waits': LOCAL_WAITS_IT,
  'browser-tab': BROWSER_TAB_IT, 'system-health': SYSTEM_HEALTH_IT, 'delete-chat': DELETE_CHAT_IT, modals: MODALS_IT, people: PEOPLE_IT, perf: PERF_IT, share: SHARE_IT, surface: SURFACE_IT };

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === 'ui-gallery' ? [] : sources(path);
    return /\.tsx?$/.test(e.name) && !/\.test\.|^i18n/.test(e.name) ? [path] : [];
  });
}

const withoutComments = (code: string) => code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '');

/** Whether `code` names one of `keys`: whole, or the root of one that is finished elsewhere (`settings.x` + `.label`). */
function saysOneOf(code: string, keys: string[]): boolean {
  const said = [...code.matchAll(/['"`]([a-zA-Z][\w-]*(?:\.[\w-]+)*\.?)(['"`]|\$\{)/g)].filter((m) => m[1]!.includes('.'));
  const whole = new Set(keys);
  return said.some(([, root, closing]) => whole.has(root!)
    || keys.some((key) => key.startsWith(root!) && (closing === '${' || root!.endsWith('.') || key[root!.length] === '.')));
}

describe('words that travel with their modules', () => {
  const files = sources(SRC).map((path) => ({ path: relative(SRC, path), code: withoutComments(readFileSync(path, 'utf8')) }));

  for (const [group, words] of Object.entries(GROUPS)) {
    test(`every module that says a word of «${group}» brings the words`, () => {
      const keys = Object.keys(words);
      const missing = files
        .filter(({ code }) => saysOneOf(code, keys) && !code.includes(`i18n-${group}-words'`))
        .map(({ path }) => path);
      expect(missing).toEqual([]);
    });

    test(`no word of «${group}» is also in the entry`, () => {
      expect(Object.keys(words).filter((key) => key in IT)).toEqual([]);
    });
  }

  test('a root finished elsewhere counts as said', () => {
    expect(saysOneOf("words('settings.keepAwake')", ['settings.keepAwake.label'])).toBe(true);
    expect(saysOneOf('t(`git.state.${s}`)', ['git.state.open'])).toBe(true);
    expect(saysOneOf("t('settings.keep')", ['settings.keepAwake.label'])).toBe(false);
  });
});
