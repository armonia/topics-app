/**
 * @covers SETPAGE-14
 *
 * The registry of the values of the page: every setting is either in it or said
 * to have no first value, every entry has words, and each way back holds.
 */
import { describe, expect, test } from 'bun:test';
import { NOTICE_TYPES } from '../../../../../shared/notice-routing';
import { DEFAULT_SETTINGS } from '../../../lib/settings';
import { addCatalogue, t } from '../../../lib/i18n';
import PAGE_IT from '../../../lib/i18n-settings-page-it';
import PAGE_EN from '../../../lib/i18n-settings-page-en';
import VALUES_IT from '../../../lib/i18n-settings-values-it';
import VALUES_EN from '../../../lib/i18n-settings-values-en';
import SYSTEM_IT from '../../../lib/i18n-settings-system-it';
import SYSTEM_EN from '../../../lib/i18n-settings-system-en';
import CONNECTIONS_IT from '../../../lib/i18n-settings-connections-it';
import CONNECTIONS_EN from '../../../lib/i18n-settings-connections-en';
import { SETTINGS } from '../settingsIndex';
import { changedValues, REGISTRY } from './registry';
import { inversePatch, mergePatches, writePatch, type Writers } from './write';
import { startValues } from './testSupport';
import type { SettingsPatch } from './model';

for (const page of [PAGE_IT, VALUES_IT, SYSTEM_IT, CONNECTIONS_IT]) addCatalogue('it', page);
for (const page of [PAGE_EN, VALUES_EN, SYSTEM_EN, CONNECTIONS_EN]) addCatalogue('en', page);

/** Settings with no first value of their own: things to read, lists of things, what belongs to an account or to the desktop shell. */
const WITHOUT_FIRST_VALUE = [
  // The engine travels with its model (`defaultModel`); `worktrees` is the block around its own rows.
  'defaultProvider', 'worktrees',
  'openAtLogin', 'noticeAppClosed', 'providers', 'relaunch', 'consumption', 'background', 'rotation', 'reserveKeys', 'brake', 'archivedAccounts',
  'mcpServers', 'mailRules', 'thisDevice', 'devices', 'machines', 'accesses', 'profileCard', 'plan', 'friends', 'organizations', 'privacy', 'outside',
  'health', 'agentsJobs', 'terminals', 'processes', 'diskSpace', 'agentTools', 'version', 'shortcuts', 'transfer', 'firstRun', 'support', 'restart',
];

const tr = (locale: 'it' | 'en') => (key: string, vars?: Record<string, string | number>) => t(key, locale, vars);
const byId = (id: string) => REGISTRY.find((e) => e.id === id)!;

describe('the registry', () => {
  test('every setting of the page is in it, or is said to have no first value', () => {
    const covered = new Set(REGISTRY.map((e) => e.setting));
    expect(SETTINGS.map((s) => s.id).filter((id) => !covered.has(id)).sort()).toEqual([...WITHOUT_FIRST_VALUE].sort());
    expect([...covered].filter((id) => !SETTINGS.some((s) => s.id === id))).toEqual([]);
    expect(new Set(REGISTRY.map((e) => e.id)).size).toBe(REGISTRY.length);
  });

  test('an installation where nobody chose has nothing changed', () => {
    const values = startValues();
    expect(REGISTRY.filter((e) => e.read(values) === undefined).map((e) => e.id)).toEqual([]);
    expect(changedValues(values).map((c) => [c.entry.id, c.value])).toEqual([]);
  });

  test('every name and first value is said in words, in both languages', () => {
    const values = startValues();
    for (const locale of ['it', 'en'] as const) {
      for (const entry of REGISTRY) {
        for (const words of [entry.name(tr(locale)), entry.say(entry.initial, values, tr(locale)), entry.sayInitial?.(tr(locale)) ?? 'ok']) {
          expect(words, `${locale} ${entry.id}`).not.toMatch(/^[a-z][A-Za-z]*\.[A-Za-z0-9_.-]+$/);
          expect(words, `${locale} ${entry.id}`).not.toBe('');
        }
      }
    }
  });

  test('a value that differs is listed, and writing its first value brings it back', () => {
    const values = startValues();
    values.local = { ...DEFAULT_SETTINGS, fontSize: 16 };
    values.app = { ...values.app!, worktreeDiskFloorGb: 40 };
    values.notices!.types.decide!.sound.volume = 80;
    expect(changedValues(values).map((c) => c.entry.id)).toEqual(['fontSize', 'noticeVolume', 'diskFloor']);
    expect(byId('noticeVolume').say(byId('noticeVolume').read(values), values, tr('it'))).toContain('Decidi tu 80%');
    expect(byId('diskFloor').write(byId('diskFloor').initial, values)).toEqual({ app: { worktreeDiskFloorGb: null } });
    expect(byId('fontSize').write(byId('fontSize').initial, values)).toEqual({ local: { fontSize: DEFAULT_SETTINGS.fontSize } });
  });

  test('an unread source is neither changed nor unchanged', () => {
    const values = { ...startValues(), app: null, notices: null };
    expect(byId('diskFloor').read(values)).toBeUndefined();
    expect(byId('noticeVolume').read(values)).toBeUndefined();
    expect(changedValues(values)).toEqual([]);
  });

  test('a ceiling in money is not said as a choice, and a percentage takes the three with it', () => {
    const values = startValues();
    values.app = { ...values.app!, subagentCapUnit: 'currency', subagentChildCap: 15 };
    const child = byId('subagentCap.child');
    expect(child.read(values)).toBe(child.initial);
    expect(mergePatches([child.write(7, values)], values).app).toEqual({
      subagentCapUnit: null, subagentChildCap: 7, subagentChainCap: null, subagentParentCap: null,
    });
  });
});

describe('writing several at once', () => {
  const patch = (values = startValues()): SettingsPatch => mergePatches([
    byId('noticeSound.decide').write('drop', values),
    byId('noticeRepeat.decide').write(3, values),
    byId('noticeChannels.finished').write({ mac: true, phone: false }, values),
    byId('diskFloor').write(30, values),
    byId('copiesPerProject').write(5, values),
    byId('fontSize').write(15, values),
    byId('theme').write('dark', values),
  ], values);

  function recorder(refuse?: keyof Writers) {
    const calls: Array<[string, unknown]> = [];
    const one = (name: string) => (arg: unknown) => {
      calls.push([name, arg]);
      if (name === refuse) throw new Error('refused');
      return Promise.resolve();
    };
    const writers = Object.fromEntries(['notices', 'app', 'cleanup', 'readable', 'local', 'theme', 'column', 'device'].map((n) => [n, one(n)])) as unknown as Writers;
    return { calls, writers };
  }

  test('each place is written once, and the way back holds what was there', async () => {
    const values = startValues();
    const { calls, writers } = recorder();
    const outcome = await writePatch(patch(values), values, writers);
    expect(calls.map((c) => c[0])).toEqual(['notices', 'app', 'local', 'theme']);
    expect(calls[0]![1]).toEqual({ decide: { sound: { on: true, id: 'drop', repeat: 3 } }, finished: { mac: true, phone: false } });
    expect(outcome.failed).toBe(false);
    expect(outcome.undo).toEqual(inversePatch(patch(values), values));
    expect(outcome.undo.app).toEqual({ worktreeDiskFloorGb: null, worktreeMaxPerProject: null });
    expect(outcome.undo.notices).toEqual({ decide: { sound: { on: true, id: 'classic', repeat: 1 } }, finished: { mac: true, phone: true } });
    expect(outcome.undo.theme).toBe('system');
  });

  test('a refused write leaves this device as it was, and undoes only what landed', async () => {
    const values = startValues();
    const { calls, writers } = recorder('app');
    const outcome = await writePatch(patch(values), values, writers);
    expect(calls.map((c) => c[0])).toEqual(['notices', 'app']);
    expect(outcome.failed).toBe(true);
    expect(Object.keys(outcome.undo)).toEqual(['notices']);
  });

  test('the cleanup rule travels whole', async () => {
    const values = startValues();
    const { calls, writers } = recorder();
    await writePatch(byId('cleanup.videoDays').write(9, values), values, writers);
    expect(calls).toEqual([['cleanup', { ...values.cleanup, videoDays: 9 }]]);
  });

  test('every notice type keeps its own entry', () => {
    expect(REGISTRY.filter((e) => e.id.startsWith('noticeSound.')).map((e) => e.id)).toEqual(NOTICE_TYPES.map((t2) => `noticeSound.${t2}`));
  });
});
