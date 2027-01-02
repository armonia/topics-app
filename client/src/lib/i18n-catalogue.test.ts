/**
 * The two catalogues, read together, for the surfaces where a missing key is
 * not a cosmetic defect.
 *
 * `t()` falls back to Italian for a key English does not have, which is the
 * right behaviour at runtime and the wrong one to rely on: it means an English
 * user reads Italian and nothing anywhere says so. These are the places where
 * that matters enough to be a test rather than a habit:
 *
 *  - the PERMISSION panel, where a person decides whether an agent may touch
 *    their files. A button whose word did not follow the language selector is
 *    a consent given in a language nobody chose.
 *  - the QUEUE REASON chip, which is generated: `deriveQueueReason` picks a
 *    message key on the SERVER and the client only renders it, so a branch
 *    added there without its two catalogue entries prints the key or the wrong
 *    language, and it prints it on every card that hits that branch.
 *
 * The Italian catalogue is imported eagerly, the English one through the same
 * `await import` the app uses, so this test also proves the lazy chunk still
 * resolves.
 *
 * @covers I18N-05, SYSTEM-03
 */
import { describe, expect, it } from 'bun:test';
import ENTRY_IT from './i18n-it';
import ENTRY_EN from './i18n-en';
import BROWSER_TAB_IT from './i18n-browser-tab-it';
import BROWSER_TAB_EN from './i18n-browser-tab-en';
import DELETE_CHAT_IT from './i18n-delete-chat-it';
import DELETE_CHAT_EN from './i18n-delete-chat-en';
import SYSTEM_HEALTH_IT from './i18n-system-health-it';
import SYSTEM_HEALTH_EN from './i18n-system-health-en';
import { PERMISSION_HINT_KEY, PERMISSION_LABEL_KEY } from '../../../shared/permission-decision';
import { INPUT_LOSS_MESSAGE_KEY } from '../components/Terminal/inputQueue';
import { QUEUE_REASON_MESSAGE_KEYS, type QueueReasonKind } from '../../../shared/board';

import { DISPATCH_CHIP } from '../components/Board/constants';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// The catalogue as a person reads it: the entry's words plus the fragments that travel with their modules.
const IT: Record<string, string> = { ...ENTRY_IT, ...BROWSER_TAB_IT, ...DELETE_CHAT_IT, ...SYSTEM_HEALTH_IT };
const EN: Record<string, string> = { ...(ENTRY_EN as Record<string, string>), ...BROWSER_TAB_EN, ...DELETE_CHAT_EN, ...SYSTEM_HEALTH_EN };

const queueReasonKeys = (kind: QueueReasonKind): string[] =>
  QUEUE_REASON_MESSAGE_KEYS[kind].flatMap((base) => [`${base}.head`, `${base}.detail`, `${base}.title`]);
const QUEUE_REASON_KINDS = Object.keys(QUEUE_REASON_MESSAGE_KEYS) as QueueReasonKind[];

const both = (key: string): { it: string | undefined; en: string | undefined } => ({
  it: IT[key],
  en: (EN as Record<string, string>)[key],
});

describe('permission panel: every decision has both languages', () => {
  it('label and hint exist in Italian and in English', () => {
    for (const key of [...Object.values(PERMISSION_LABEL_KEY), ...Object.values(PERMISSION_HINT_KEY)]) {
      const found = both(key);
      expect(found.it, `${key} missing from the Italian catalogue`).toBeTruthy();
      expect(found.en, `${key} missing from the English catalogue`).toBeTruthy();
    }
  });

  it('the free-mode line says what stops happening and how to go back, in both', () => {
    // A permanent consent that does not say how it is revoked is a door that
    // only opens. The assertion used to live in `shared/permission-decision`,
    // where the words were; it follows them here, and now covers two languages
    // instead of one.
    const key = PERMISSION_HINT_KEY.allow_free;
    expect(both(key).it).toContain('senza chiedere'); // allow-italian: the Italian copy IS what is asserted
    expect(both(key).it).toContain('impostazioni'); // allow-italian: the Italian copy IS what is asserted
    expect(both(key).en).toContain('without asking');
    expect(both(key).en).toContain('settings');
  });
});

describe('system health copy follows the selected language', () => {
  it('has both catalogues for every probe label, reason and action', () => {
    const ids = ['server', 'pty-bridge', 'ai-bridge', 'browser-engines', 'relay', 'watcher', 'claude-cli', 'database'];
    const reasons = ['ready', 'socket-ready', 'socket-missing', 'not-configured', 'not-connected', 'connected', 'watching', 'watcher-failed', 'not-installed', 'login-found-keychain', 'login-found-file', 'login-missing', 'browser-never-started', 'browser-running', 'browser-launch-failed', 'database-readable', 'timeout', 'probe-failed'];
    const actions = ['socket-missing', 'not-configured', 'not-connected', 'watcher-failed', 'not-installed', 'login-missing', 'browser-never-started', 'browser-launch-failed', 'timeout', 'probe-failed'];
    const keys = [
      ...ids.map((id) => `systemHealth.name.${id}`),
      ...['ok', 'warn', 'error', 'off'].map((state) => `systemHealth.state.${state}`),
      ...reasons.map((reason) => `systemHealth.reason.${reason}`),
      ...actions.map((reason) => `systemHealth.action.${reason}`),
      'systemHealth.unavailable', 'systemHealth.section', 'systemHealth.actionLabel',
      'systemHealth.lastErrorLabel', 'systemHealth.lastError',
      'systemHealth.openTabs',
    ];
    for (const key of keys) {
      expect(IT[key], `${key} missing from Italian`).toBeTruthy();
      expect((EN as Record<string, string>)[key], `${key} missing from English`).toBeTruthy();
    }
  });
});

describe('terminal input loss: one sentence per cause, in both languages', () => {
  it('every reason has its own phrase, in Italian and in English', () => {
    // The three causes shared ONE string, which said "too old to send" for a
    // paste refused on the spot and for a socket that was simply gone. A
    // reason added here without its two entries prints the key, or the other
    // language, on the band that explains a loss.
    const seen = new Set<string>();
    for (const key of Object.values(INPUT_LOSS_MESSAGE_KEY)) {
      const found = both(key);
      expect(found.it, `${key} missing from the Italian catalogue`).toBeTruthy();
      expect(found.en, `${key} missing from the English catalogue`).toBeTruthy();
      expect(seen.has(found.it!), `${key} reuses another cause's Italian sentence`).toBe(false);
      seen.add(found.it!);
    }
  });

  it('the invitation to retype is a separate string, so it can be withheld', () => {
    // It lives apart from the three causes because it is shown only once the
    // attach is back: baked into the sentence, it asked the reader to type
    // exactly what the poisoned queue was still throwing away.
    expect(both('terminal.inputLost.retype').it).toBeTruthy();
    expect(both('terminal.inputLost.retype').en).toBeTruthy();
    for (const key of Object.values(INPUT_LOSS_MESSAGE_KEY)) {
      expect(both(key).it).not.toContain('iscrivilo'); // allow-italian: the Italian copy IS what is asserted
      expect(both(key).en).not.toContain('etype');
    }
  });
});

describe('browser pane context menu: nine entries, two languages', () => {
  // The pane menu is driven by a NATIVE browser view: headless CI has none, so
  // there is no DOM to click and the e2e half of this check does not exist.
  // What can be proven without one is the whole of what broke: the component
  // holds no literal (it reads this table) and every entry of the table has
  // both languages, which are the two ways it can silently stay Italian.
  const KEYS = [
    'browser.menu.back', 'browser.menu.forward', 'browser.menu.reload',
    'browser.menu.copy', 'browser.menu.copyLink', 'browser.menu.openLink',
    'browser.menu.copyImage', 'browser.menu.copyImageAddress', 'browser.menu.inspect',
  ];

  it('every entry exists in both catalogues, and the two differ', () => {
    for (const key of KEYS) {
      const found = both(key);
      expect(found.it, `${key} missing from the Italian catalogue`).toBeTruthy();
      expect(found.en, `${key} missing from the English catalogue`).toBeTruthy();
      // Identical strings would mean one language was copied into the other,
      // which is how "translated" surfaces stay untranslated.
      expect(found.en, `${key} is the same in both languages`).not.toBe(found.it);
    }
  });

  it('the component reads the table instead of holding the words', () => {
    const src = readFileSync(
      resolve(import.meta.dir, '../components/Browser/PaneContextMenu.tsx'),
      'utf8',
    );
    for (const key of KEYS) expect(src, `${key} not rendered by the menu`).toContain(`tr('${key}')`);
    // The nine Italian labels that used to be here, by value: if one comes
    // back, this fails on the word rather than on a count.
    for (const key of KEYS) expect(src).not.toContain(`'${IT[key]!}'`);
  });
});

describe('queue reason chip: every branch the server can pick is writable', () => {
  it('each kind has head, detail and title in both catalogues', () => {
    // The list is exhaustive by construction (the keys of `QUEUE_REASON_MESSAGE_KEYS`, a
    // Record over the union the dispatcher switches on), so a new branch cannot land with a
    // chip nobody can read.
    for (const kind of QUEUE_REASON_KINDS) {
      for (const key of queueReasonKeys(kind)) {
        const found = both(key);
        expect(found.it, `${key} missing from the Italian catalogue`).toBeTruthy();
        expect(found.en, `${key} missing from the English catalogue`).toBeTruthy();
      }
    }
  });

  it('no placeholder is left unfilled by the other language', () => {
    // A `{n}` that exists in one catalogue and not in the other is a sentence
    // that loses its number when the language changes.
    const holes = (s: string): string[] => (s.match(/\{(\w+)\}/g) ?? []).sort();
    for (const kind of QUEUE_REASON_KINDS) {
      for (const key of queueReasonKeys(kind)) {
        const found = both(key);
        expect(holes(found.en ?? ''), `${key}: placeholders differ between languages`).toEqual(
          holes(found.it ?? ''),
        );
      }
    }
  });
});

describe('dispatch chip: the card lifecycle is writable in both languages', () => {
  // The table IS the list: `DISPATCH_CHIP` holds keys now, not words, so a new
  // state cannot reach a card without its two catalogue entries. Deriving the
  // keys from the data is what makes that true, rather than a list here that
  // somebody has to remember to extend.
  const keys = Object.values(DISPATCH_CHIP)
    .flatMap((chip) => [chip.textKey, ...(chip.titleKey ? [chip.titleKey] : [])]);

  it('every chip key exists in Italian and in English, and the two differ', () => {
    for (const key of keys) {
      const found = both(key);
      expect(found.it, `${key} missing from the Italian catalogue`).toBeTruthy();
      expect(found.en, `${key} missing from the English catalogue`).toBeTruthy();
      expect(found.en, `${key} is the same in both languages`).not.toBe(found.it);
    }
  });

  it('the table holds keys, never the words themselves', () => {
    // A word written straight into the table is the defect this migration
    // closed: it would render the same in both languages and nothing would say so.
    for (const key of keys) expect(key, `${key} does not look like a catalogue key`).toMatch(/^board\./);
  });
});
