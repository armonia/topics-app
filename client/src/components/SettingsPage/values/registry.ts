/**
 * THE ONE REGISTRY of the values of the Settings page: for each, the value
 * nobody chose, how it is read, how it is written and how it is said in words.
 * «Changed», «Export» and «Import» walk this list and nothing else.
 *
 * First values are imported from where the app applies them, never written here.
 */
import '../../../lib/i18n-settings-parts-words';
import '../../../lib/i18n-settings-words';
import '../../../lib/i18n-perf-words';
import '../../../lib/i18n-surface-words';
import {
  DECIDE_AGAIN_MINUTES, DEFAULT_NOTICE_CHOICE, NOTICE_REPEAT_MAX, NOTICE_SOUND_IDS, NOTICE_TYPES, OWN_SOUND_ID, type DecideAgainMinutes, type NoticeType,
} from '../../../../../shared/notice-routing';
import {
  DEFAULT_COMMAND_MAX_MINUTES, DEFAULT_MEDIA_CLEANUP, DEFAULT_PROJECT_LIMIT_PCT, DEFAULT_READABLE_VIEW_ON,
  DEFAULT_SUBAGENT_CAPS_PCT, MEDIA_CLEANUP_DAYS_RANGE,
} from '../../../../../shared/setting-defaults';
import {
  CARGO_TARGET_MODES, DEFAULT_CARGO_TARGET_MODE, DEFAULT_GC_FOREIGN_MODE, DEFAULT_WORKTREE_ABANDON_DAYS,
  DEFAULT_WORKTREE_DISK_FLOOR_GB, DEFAULT_WORKTREE_MAX_PER_PROJECT, DEFAULT_WORKTREE_QUARANTINE_DAYS, GC_FOREIGN_MODES,
  WORKTREE_ABANDON_DAYS_RANGE, WORKTREE_DISK_FLOOR_RANGE, WORKTREE_MAX_PER_PROJECT_RANGE, WORKTREE_QUARANTINE_DAYS_RANGE,
} from '../../../../../shared/worktree-settings';
import { BROWSER_STORE_REAP_MAX_DAYS, BROWSER_STORE_REAP_MIN_DAYS, resolveBrowserStoreReap } from '../../../../../shared/browser-store-reap';
import { DEFAULT_CALENDAR_HORIZON_DAYS, DEFAULT_CALENDAR_REFRESH_MINUTES } from '../../../../../shared/calendar';
import { DEFAULT_CLOSE_PHRASES } from '../../../../../shared/close-phrase';
import { EFFORT_TIERS } from '../../../../../shared/effort';
import { SUBAGENT_MODELS } from '../../../../../shared/subagent-models';
import { AGENT_RUNTIMES } from '../../../../../shared/types';
import { DEFAULT_SETTINGS } from '../../../lib/settings';
import { WIDTH_MAX, WIDTH_MIN } from '../../../lib/chatWidth';
import { DEFAULT_THEME_MODE } from '../../../hooks/useTheme';
import { DEFAULT_COLUMN } from '../../../hooks/useSidebarState';
import { DEFAULT_PANE_MEMORY_EVICTION } from '../../../state/nativePaneMemory';
import type { AppSettings, ThemeMode } from '../../../types';
import type { AppBehaviorSettings } from '../../../lib/api';
import { NOTICE_TYPE_WORDS, NO_SOUND, soundChoice, soundName, soundPatch, type SoundChoice } from '../noticeTypesModel';
import { quietZone } from '../notices/quietHours';
import { listOf } from '../agents/workCopiesModel';
import { sameValue, type Caution, type FromFile, type RegistryEntry, type SettingsValues, type SayKey } from './model';

type Entry<V> = RegistryEntry<V>;
type FileRule<V> = NonNullable<Entry<V>['file']>;

const item = (setting: string) => (tr: SayKey) => tr(`settingsPage.item.${setting}`);
const onOff = (v: boolean, _values: SettingsValues, tr: SayKey) => tr(v ? 'settingsPage.on' : 'settingsPage.off');
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/* ── What a file may hold ─────────────────────────────────────────────────── */

const accept = <V,>(value: V): FromFile<V> => ({ value });
const bool = (raw: unknown) => (typeof raw === 'boolean' ? accept(raw) : null);
const whole = (min: number, max: number) => (raw: unknown) =>
  (typeof raw === 'number' && Number.isInteger(raw) && raw >= min && raw <= max ? accept(raw) : null);
const oneOf = <V,>(choices: readonly V[]) => (raw: unknown) => (choices.includes(raw as V) ? accept(raw as V) : null);

/** On where it was off: the cleanup starts, or the spending does. */
const turnsOn = (reason: Caution) => (now: boolean, next: boolean) => (!now && next ? reason : null);
const lowered = (reason: Caution) => (now: number, next: number) => (next < now ? reason : null);
/** A ceiling where `0` means none. */
const raised = (reason: Caution) => (now: number, next: number) => (now !== 0 && (next === 0 || next > now) ? reason : null);

/* ── Where a value lives ──────────────────────────────────────────────────── */

function local<K extends keyof AppSettings>(
  id: string, setting: string, key: K, say: Entry<AppSettings[K]>['say'], file?: FileRule<AppSettings[K]>,
): Entry<AppSettings[K]> {
  return {
    id, setting, name: item(setting), initial: DEFAULT_SETTINGS[key], say, file,
    read: (values) => values.local[key],
    write: (value) => ({ local: { [key]: value } }),
  };
}

const flag = (id: string, key: 'showBoardRow' | 'closeArchives' | 'pinnedClosable' | 'footMemory' | 'footCpu' | 'footFps' | 'notificationsEnabled' | 'notificationsSound' | 'notifyEvenWhenFocused', setting = id) =>
  local(id, setting, key, onOff, { parse: bool });

/** A field of the server's settings, where `null` is «nobody chose». */
function server<K extends keyof AppBehaviorSettings, V>(o: {
  id: string; setting?: string; key: K; initial: V;
  /** The stored value read as the value in force. */
  from?: (stored: AppBehaviorSettings[K]) => V;
  to?: (value: V) => AppBehaviorSettings[K];
  name?: Entry<V>['name']; say: Entry<V>['say']; sayInitial?: Entry<V>['sayInitial']; file?: FileRule<V>;
}): Entry<V> {
  const setting = o.setting ?? o.id;
  const from = o.from ?? ((stored) => (stored ?? o.initial) as V);
  // Writing the first value back clears the choice, so it keeps following the app.
  const to = o.to ?? ((value) => (sameValue(value, o.initial) ? null : value) as AppBehaviorSettings[K]);
  return {
    id: o.id, setting, name: o.name ?? item(setting), initial: o.initial, say: o.say, sayInitial: o.sayInitial, file: o.file,
    read: (values) => (values.app ? from(values.app[o.key]) : undefined),
    write: (value) => ({ app: { [o.key]: to(value) } }),
  };
}

/* ── Look and column ──────────────────────────────────────────────────────── */

const LANGUAGES = ['auto', 'it', 'en'] as const;

const APPEARANCE: Entry<never>[] = [
  {
    id: 'theme', setting: 'theme', name: item('theme'), initial: DEFAULT_THEME_MODE,
    read: (v) => v.theme,
    write: (theme) => ({ theme }),
    say: (mode: ThemeMode, _v, tr) => tr(`appearance.theme.${mode}`),
    file: { parse: oneOf<ThemeMode>(['light', 'dark', 'system']) },
  } satisfies Entry<ThemeMode>,
  local('fontSize', 'fontSize', 'fontSize', (n) => `${n} px`, { parse: whole(12, 18) }),
  local('density', 'density', 'messageDensity', (d, _v, tr) => tr(`appearance.density.${d}`), { parse: oneOf<AppSettings['messageDensity']>(['compact', 'comfortable']) }),
  local('chatWidth', 'chatWidth', 'chatMaxWidth', (n, _v, tr) => (n === 0 ? tr('appearance.full') : `${n} px`), {
    // `0` is the whole window.
    parse: (raw) => (raw === 0 ? accept(0) : whole(WIDTH_MIN, WIDTH_MAX)(raw)),
  }),
  local('language', 'language', 'language', (l, _v, tr) => tr(`settingsValues.language.${l ?? 'auto'}`), { parse: oneOf<AppSettings['language']>(LANGUAGES) }),
  // Of this computer only: never in a file.
  local('floatingSplits', 'floatingSplits', 'floatingSplits', onOff),
  server({ id: 'timeZone', key: 'timeZone', initial: null as string | null, say: (zone, _v, tr) => zone ?? tr('settingsPage.timeZone.device') }),
] as Entry<never>[];

const column = <K extends 'viewMode' | 'showArchived'>(id: string, key: K, say: Entry<typeof DEFAULT_COLUMN[K]>['say'], parse: FileRule<typeof DEFAULT_COLUMN[K]>['parse']): Entry<typeof DEFAULT_COLUMN[K]> => ({
  id, setting: id, name: item(id), initial: DEFAULT_COLUMN[key], say,
  read: (v) => v.column[key],
  write: (value) => ({ column: { [key]: value } }),
  file: { parse },
});

const COLUMN = [
  // `both` is an older layout the page no longer offers: said in words, never carried to another computer.
  local('tabs', 'tabs', 'tabsPosition', (p, _v, tr) => tr(p === 'both' ? 'settingsValues.tabs.both' : `settingsPage.tabs.${p}`), {
    parse: oneOf<AppSettings['tabsPosition']>(['side', 'top']), omit: (v) => v.local.tabsPosition === 'both',
  }),
  column('order', 'viewMode', (m, _v, tr) => tr(m === 'state' ? 'settingsPage.order.state' : 'settingsPage.order.manual'), oneOf(['timeline', 'state'] as const)),
  flag('boardRow', 'showBoardRow'),
  column('archived', 'showArchived', onOff, bool),
  flag('closeArchives', 'closeArchives'),
  flag('pinnedClosable', 'pinnedClosable'),
  flag('footMemory', 'footMemory'),
  flag('footCpu', 'footCpu'),
  flag('footFps', 'footFps'),
] as Entry<never>[];

/* ── Notices ──────────────────────────────────────────────────────────────── */

type Channels = { mac: boolean; phone: boolean };
type PerType<V> = Partial<Record<NoticeType, V>>;
type Hours = { from: string; to: string } | null;

const typeName = (of: NoticeType, what: string) => (tr: SayKey) => tr(`settingsValues.notice.${what}`, { type: tr(NOTICE_TYPE_WORDS[of]) });
const eachType = <V,>(value: (of: NoticeType) => V): Record<NoticeType, V> => Object.fromEntries(NOTICE_TYPES.map((of) => [of, value(of)])) as Record<NoticeType, V>;

/** A file may name only some types: the others stay as they are. */
function perType<V>(raw: unknown, now: PerType<V>, check: (v: unknown) => FromFile<V> | null): FromFile<PerType<V>> | null {
  if (!isRecord(raw)) return null;
  const next: PerType<V> = { ...now };
  for (const [key, value] of Object.entries(raw)) {
    const of = NOTICE_TYPES.find((t) => t === key);
    const checked = check(value);
    if (!of || !checked) return null;
    next[of] = checked.value;
  }
  return accept(next);
}

function typeEntries(of: NoticeType): Entry<never>[] {
  const channels: Entry<Channels> = {
    id: `noticeChannels.${of}`, setting: 'noticeTypes', name: typeName(of, 'channels'),
    initial: { mac: DEFAULT_NOTICE_CHOICE.mac, phone: DEFAULT_NOTICE_CHOICE.phone },
    read: (v) => { const p = v.notices?.types[of]; return p && { mac: p.mac, phone: p.phone }; },
    write: (value) => ({ notices: { [of]: { mac: value.mac, phone: value.phone } } }),
    say: ({ mac, phone }, _v, tr) => tr(`settingsValues.channels.${mac ? (phone ? 'both' : 'mac') : phone ? 'phone' : 'bell'}`),
    file: {
      parse: (raw) => (isRecord(raw) && typeof raw.mac === 'boolean' && typeof raw.phone === 'boolean'
        ? accept({ mac: raw.mac, phone: raw.phone }) : null),
    },
  };
  const sound: Entry<SoundChoice> = {
    id: `noticeSound.${of}`, setting: 'noticeTypes', name: typeName(of, 'sound'),
    initial: DEFAULT_NOTICE_CHOICE.sound.on ? DEFAULT_NOTICE_CHOICE.sound.id : NO_SOUND,
    read: (v) => { const p = v.notices?.types[of]; return p && soundChoice(p); },
    write: (value) => ({ notices: { [of]: { sound: soundPatch(value) } } }),
    say: (choice, v, tr) => (choice === OWN_SOUND_ID && !v.notices?.ownSound ? tr('settingsValues.sound.own') : soundName(choice, v.notices?.ownSound ?? null, tr)),
    file: {
      parse: (raw, v) => {
        if (raw === OWN_SOUND_ID) {
          // The sound itself does not travel: here it is the one given on this computer, or «Classic».
          if (!v.notices?.ownSound) return { value: 'classic', note: 'ownSoundMissing' };
          return { value: OWN_SOUND_ID, note: 'ownSoundHere' };
        }
        return oneOf<SoundChoice>([...NOTICE_SOUND_IDS, NO_SOUND])(raw);
      },
    },
  };
  const repeat: Entry<number> = {
    id: `noticeRepeat.${of}`, setting: 'noticeRepeat', name: typeName(of, 'repeat'), initial: DEFAULT_NOTICE_CHOICE.sound.repeat,
    read: (v) => v.notices?.types[of]?.sound.repeat,
    write: (value) => ({ notices: { [of]: { sound: { repeat: value } } } }),
    say: (n, _v, tr) => tr(n === 1 ? 'settingsValues.times.one' : 'settingsValues.times', { n }),
    file: { parse: whole(1, NOTICE_REPEAT_MAX) },
  };
  return [channels, sound, repeat] as Entry<never>[];
}

/** The page has one volume and one window of quiet hours: here each is one value, told apart by type only when they differ. */
function fromTypes<V>(v: SettingsValues, pick: (of: NoticeType) => V | undefined): Record<NoticeType, V> | undefined {
  if (!v.notices || NOTICE_TYPES.some((of) => !v.notices!.types[of])) return undefined;
  return eachType((of) => pick(of) as V);
}

const volume: Entry<PerType<number>> = {
  id: 'noticeVolume', setting: 'noticeVolume', name: item('noticeVolume'),
  initial: eachType(() => DEFAULT_NOTICE_CHOICE.sound.volume),
  read: (v) => fromTypes(v, (of) => v.notices!.types[of]!.sound.volume),
  write: (value) => ({ notices: Object.fromEntries(Object.entries(value).map(([of, n]) => [of, { sound: { volume: n } }])) }),
  say: (value, _v, tr) => {
    const all = [...new Set(Object.values(value))];
    return all.length === 1 ? `${all[0]}%` : NOTICE_TYPES.filter((of) => value[of] !== undefined).map((of) => `${tr(NOTICE_TYPE_WORDS[of])} ${value[of]}%`).join(', ');
  },
  file: { parse: (raw, v) => perType(raw, volume.read(v) ?? {}, whole(0, 100)) },
};

const again: Entry<DecideAgainMinutes | null> = {
  id: 'noticeAgain', setting: 'noticeAgain', name: item('noticeAgain'), initial: DEFAULT_NOTICE_CHOICE.sound.againMin,
  read: (v) => { const p = v.notices?.types.decide; return p && (p.sound.againMin ?? null); },
  write: (value) => ({ notices: { decide: { sound: { againMin: value } } } }),
  say: (n, _v, tr) => (n === null ? tr('settingsPage.never') : tr('settingsPage.again.minutes', { n })),
  file: { parse: oneOf<DecideAgainMinutes | null>([null, ...DECIDE_AGAIN_MINUTES]) },
};

const HOUR = /^([01]\d|2[0-3]):[0-5]\d$/;
const hours = (raw: unknown): FromFile<Hours> | null => {
  if (raw === null) return accept(null);
  if (!isRecord(raw) || typeof raw.from !== 'string' || typeof raw.to !== 'string') return null;
  return HOUR.test(raw.from) && HOUR.test(raw.to) && raw.from !== raw.to ? accept({ from: raw.from, to: raw.to }) : null;
};

/** The zone is this device's business: a file carries the hours alone. */
const zoneHere = () => (typeof window === 'undefined' ? null : quietZone(window.location.origin, Intl.DateTimeFormat().resolvedOptions().timeZone));

const quiet: Entry<PerType<Hours>> = {
  id: 'quietHours', setting: 'quietHours', name: item('quietHours'),
  initial: eachType(() => DEFAULT_NOTICE_CHOICE.sound.quietHours),
  read: (v) => fromTypes<Hours>(v, (of) => { const q = v.notices!.types[of]!.sound.quietHours; return q ? { from: q.from, to: q.to } : null; }),
  write: (value) => ({
    notices: Object.fromEntries(Object.entries(value).map(([of, h]) => [of, { sound: { quietHours: h ? { ...h, tz: zoneHere() } : null } }])),
  }),
  say: (value, _v, tr) => {
    const set = NOTICE_TYPES.filter((of) => value[of]);
    if (set.length === 0) return tr('settingsValues.quiet.off');
    const window = (h: Hours) => `${h!.from}-${h!.to}`;
    if (new Set(set.map((of) => window(value[of]!))).size > 1) {
      return set.map((of) => `${tr(NOTICE_TYPE_WORDS[of])} ${window(value[of]!)}`).join(', ');
    }
    const awake = NOTICE_TYPES.filter((of) => value[of] === null);
    return awake.length
      ? tr('settingsValues.quiet.except', { hours: window(value[set[0]!]!), types: awake.map((of) => tr(NOTICE_TYPE_WORDS[of])).join(', ') })
      : window(value[set[0]!]!);
  },
  file: { parse: (raw, v) => perType(raw, quiet.read(v) ?? {}, hours) },
};

const DOCK = ['lit', 'needs-you'] as const;

const NOTICES = [
  flag('notices', 'notificationsEnabled'),
  { ...flag('topicsSound', 'notificationsSound', 'noticeWhileOpen'), name: (tr: SayKey) => tr('notif.level.sound') },
  { ...flag('noticeWhileOpen', 'notifyEvenWhenFocused'), name: (tr: SayKey) => tr('notif.level.focused') },
  ...NOTICE_TYPES.flatMap(typeEntries),
  volume,
  again,
  quiet,
  server({
    id: 'dockCount', key: 'dockCount', initial: 'lit' as string,
    say: (v, _values, tr) => tr(v === 'needs-you' ? 'settingsPage.dockCount.needsYou' : 'settingsPage.dockCount.lit'),
    file: { parse: oneOf<string>(DOCK) },
  }),
  server({
    id: 'finishedSeen', key: 'finishedSeenAfterHours', initial: 0,
    say: (n, _v, tr) => (n === 0 ? tr('settingsPage.never') : tr('settingsPage.hours', { n })),
    file: { parse: whole(0, 24 * 365) },
  }),
] as Entry<never>[];

/* ── Agents ───────────────────────────────────────────────────────────────── */

export interface SessionModel { provider: string | null; model: string | null }

const sessionModel: Entry<SessionModel> = {
  id: 'sessionModel', setting: 'defaultModel', name: item('defaultModel'), initial: { provider: null, model: null },
  read: (v) => (v.app ? { provider: v.app.sessionDefaultProvider ?? null, model: v.app.sessionDefaultModel ?? null } : undefined),
  write: (value) => ({ app: { sessionDefaultProvider: value.provider, sessionDefaultModel: value.model } }),
  say: ({ provider, model }, v, tr) => {
    if (!provider) return tr('sessionDefaults.auto');
    const engine = v.catalog?.[provider];
    const name = model ? engine?.models.find((m) => m.value === model)?.label ?? model : tr('sessionDefaults.auto');
    return `${engine?.label ?? provider} · ${name}`;
  },
  file: {
    parse: (raw, v) => {
      if (!isRecord(raw)) return null;
      const { provider, model } = raw;
      if (provider === null) return model === null ? accept({ provider: null, model: null }) : null;
      if (typeof provider !== 'string' || !v.catalog || !Object.hasOwn(v.catalog, provider)) return null;
      if (model === null) return accept({ provider, model: null });
      if (typeof model !== 'string' || !v.catalog[provider]!.models.some((m) => m.value === model)) return null;
      return accept({ provider, model });
    },
  },
};

const rank = (effort: string | null) => (effort === null ? -1 : (EFFORT_TIERS as readonly string[]).indexOf(effort));
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

type CapField = 'subagentChildCap' | 'subagentChainCap' | 'subagentParentCap';
const CAPS: ReadonlyArray<readonly ['child' | 'chain' | 'parent', CapField]> = [['child', 'subagentChildCap'], ['chain', 'subagentChainCap'], ['parent', 'subagentParentCap']];
export const CAP_FIELDS: readonly CapField[] = CAPS.map(([, field]) => field);

/** A ceiling written in money is read as «not chosen», as on the page: nothing here is ever an amount. */
function cap([id, field]: (typeof CAPS)[number]): Entry<number> {
  const initial = DEFAULT_SUBAGENT_CAPS_PCT[id];
  return {
    id: `subagentCap.${id}`, setting: 'subagentCaps', name: (tr) => tr(`settingsPage.agents.caps.${id}`), initial,
    read: (v) => (v.app ? (v.app.subagentCapUnit === 'currency' ? initial : v.app[field] ?? initial) : undefined),
    write: (value) => ({ app: { [field]: value === initial ? null : value } }),
    say: (n, _v, tr) => (n === 0 ? tr('settingsPage.agents.caps.off') : `${n}%`),
    // A ceiling in money has no percentage to write: it stays out of the file.
    file: { parse: whole(0, 100), caution: raised('spends'), omit: (v) => v.app?.subagentCapUnit === 'currency' },
  };
}

const daysSay = (n: number, _v: SettingsValues, tr: SayKey) => tr(n === 1 ? 'worktrees.page.day' : 'worktrees.days', { n });

function cleanupDays(key: 'proofDays' | 'videoDays', words: string): Entry<number> {
  return {
    id: `cleanup.${key}`, setting: 'mediaCleanup', name: (tr) => tr(words), initial: DEFAULT_MEDIA_CLEANUP[key], say: daysSay,
    read: (v) => v.cleanup?.[key],
    write: (value) => ({ cleanup: { [key]: value } }),
    file: { parse: whole(MEDIA_CLEANUP_DAYS_RANGE.min, MEDIA_CLEANUP_DAYS_RANGE.max), caution: lowered('deletes') },
  };
}

const range = (r: { min: number; max: number }) => whole(r.min, r.max);
const ranged = (id: string, key: 'worktreeDiskFloorGb' | 'worktreeMaxPerProject' | 'worktreeAbandonDays' | 'worktreeQuarantineDays', initial: number, r: { min: number; max: number }, say: Entry<number>['say'], caution: Caution) =>
  server({ id, key, initial, say, file: { parse: range(r), caution: lowered(caution) } });

const FINISHED_OFF = 'off';
/** The stored text as the list the page shows; `null` there is the first phrases. */
const phrases = (stored: string | null) => (stored === null ? [...DEFAULT_CLOSE_PHRASES] : stored.trim().toLowerCase() === FINISHED_OFF ? [] : listOf(stored));
const PHRASE_MAX = 80;
const PHRASES_MAX = 20;

const AGENTS = [
  sessionModel,
  server({
    id: 'effort', key: 'sessionDefaultEffort', initial: null as string | null,
    say: (e, _v, tr) => e ?? tr('sessionDefaults.auto'),
    file: { parse: oneOf<string | null>([null, ...EFFORT_TIERS]), caution: (now, next) => (rank(next) > rank(now) ? 'spends' : null) },
  }),
  server({
    id: 'fast', key: 'sessionDefaultFast', initial: false, say: onOff,
    file: { parse: bool, caution: turnsOn('spends') },
  }),
  server({
    id: 'subagentModel', key: 'taskSubagentModel', initial: null as string | null,
    say: (m, _v, tr) => (m ? capital(m) : tr('sessionDefaults.profile')),
    file: { parse: oneOf<string | null>([null, ...SUBAGENT_MODELS.filter((m) => m !== 'inherit')]) },
  }),
  server({
    id: 'runtime', key: 'agentRuntime', initial: null as string | null,
    from: (stored) => (stored && (AGENT_RUNTIMES as readonly string[]).includes(stored) ? stored : null),
    to: (value) => value as AppBehaviorSettings['agentRuntime'],
    say: (r, _v, tr) => tr(r ? `runtime.${r}` : 'runtime.topicsDefault'),
  }),
  server({ id: 'checkpoints', key: 'turnCheckpointsEnabled', initial: false, say: onOff }),
  server({ id: 'keepAwake', key: 'keepAwakeEnabled', initial: true, say: onOff }),
  server({
    id: 'commandLimit', key: 'commandMaxMinutes', initial: DEFAULT_COMMAND_MAX_MINUTES,
    say: (n, _v, tr) => (n === 0 ? tr('settingsPage.never') : tr('settingsPage.minutes', { n })),
    file: { parse: whole(0, 24 * 60), caution: raised('runsLonger') },
  }),
  {
    id: 'readable', setting: 'readable', name: item('readable'), initial: DEFAULT_READABLE_VIEW_ON, say: onOff,
    read: (v: SettingsValues) => v.readable?.fallbackEnabled,
    write: (value: boolean) => ({ readable: { fallbackEnabled: value } }),
  } satisfies Entry<boolean>,
  {
    id: 'mediaCleanup', setting: 'mediaCleanup', name: item('mediaCleanup'), initial: DEFAULT_MEDIA_CLEANUP.enabled as boolean, say: onOff,
    read: (v: SettingsValues) => v.cleanup?.enabled,
    write: (value: boolean) => ({ cleanup: { enabled: value } }),
    file: { parse: bool, caution: turnsOn('deletes') },
  } satisfies Entry<boolean>,
  cleanupDays('proofDays', 'settings.mediaCleanup.proofs'),
  cleanupDays('videoDays', 'settings.mediaCleanup.videos'),
  // The proposal made to a project without a limit (the limits themselves stay here). One in money reads as «not chosen».
  {
    id: 'projectLimit', setting: 'projectLimit', name: item('projectLimit'), initial: DEFAULT_PROJECT_LIMIT_PCT as number, say: (n: number) => `${n}%`,
    read: (v: SettingsValues) => (v.app ? (v.app.quotaDefaultUnit === 'currency' ? DEFAULT_PROJECT_LIMIT_PCT : v.app.quotaDefaultLimit ?? DEFAULT_PROJECT_LIMIT_PCT) : undefined),
    write: (value: number) => ({ app: value === DEFAULT_PROJECT_LIMIT_PCT ? { quotaDefaultLimit: null, quotaDefaultUnit: null } : { quotaDefaultLimit: value, quotaDefaultUnit: 'pct' } }),
  } satisfies Entry<number>,
  ...CAPS.map(cap),
  ranged('diskFloor', 'worktreeDiskFloorGb', DEFAULT_WORKTREE_DISK_FLOOR_GB, WORKTREE_DISK_FLOOR_RANGE, (n, _v, tr) => tr('worktrees.gb', { n }), 'fillsDisk'),
  ranged('copiesPerProject', 'worktreeMaxPerProject', DEFAULT_WORKTREE_MAX_PER_PROJECT, WORKTREE_MAX_PER_PROJECT_RANGE, (n) => String(n), 'deletes'),
  ranged('idleBranch', 'worktreeAbandonDays', DEFAULT_WORKTREE_ABANDON_DAYS, WORKTREE_ABANDON_DAYS_RANGE, daysSay, 'deletes'),
  ranged('quarantineDays', 'worktreeQuarantineDays', DEFAULT_WORKTREE_QUARANTINE_DAYS, WORKTREE_QUARANTINE_DAYS_RANGE, daysSay, 'deletes'),
  server({
    id: 'otherCopies', key: 'gcForeign', initial: DEFAULT_GC_FOREIGN_MODE as string,
    to: (value) => (value === DEFAULT_GC_FOREIGN_MODE ? null : value) as AppBehaviorSettings['gcForeign'],
    say: (m, _v, tr) => tr(`worktrees.foreign.${m}`),
    file: { parse: oneOf<string>(GC_FOREIGN_MODES), caution: (now, next) => (now === 'off' && next === 'merged' ? 'deletes' : null) },
  }),
  server({
    id: 'rustBuild', key: 'cargoTargetMode', initial: DEFAULT_CARGO_TARGET_MODE as string,
    to: (value) => (value === DEFAULT_CARGO_TARGET_MODE ? null : value) as AppBehaviorSettings['cargoTargetMode'],
    say: (m, _v, tr) => tr(m === 'shared' ? 'worktrees.page.cargo.shared' : 'worktrees.page.cargo.own'),
    file: { parse: oneOf<string>(CARGO_TARGET_MODES) },
  }),
  server({
    id: 'finishedPhrases', key: 'finishedSessionPhrases', initial: [...DEFAULT_CLOSE_PHRASES] as string[],
    from: phrases,
    to: (list) => (sameValue(list, [...DEFAULT_CLOSE_PHRASES]) ? null : list.join('\n') || FINISHED_OFF),
    say: (list, _v, tr) => (list.length ? list.map((p) => `«${p}»`).join(', ') : tr('settingsPage.never')),
    sayInitial: (tr) => tr('worktrees.page.finished.first'),
    file: {
      // One phrase per entry: a separator inside would read back as two.
      parse: (raw) => (Array.isArray(raw) && raw.length <= PHRASES_MAX
        && raw.every((p) => typeof p === 'string' && p.trim() === p && p.length > 0 && p.length <= PHRASE_MAX && !/[,\p{Cc}]/u.test(p) && p.toLowerCase() !== FINISHED_OFF)
        ? accept(raw as string[]) : null),
      caution: (now, next) => (next.some((p) => !now.includes(p)) ? 'archives' : null),
    },
  }),
  // Folders belong to this computer: listed among the changed, never in a file.
  server({
    id: 'copiesFolder', key: 'worktreeRoot', initial: null as string | null,
    say: (root, _v, tr) => root ?? tr('settingsValues.folder.default'),
  }),
  server({
    id: 'deletableFolders', key: 'agentDeletableFolders', initial: [] as string[],
    from: (stored) => listOf(stored), to: (list) => list.join('\n') || null,
    say: (list, _v, tr) => (list.length ? list.join(', ') : tr('settingsValues.none')),
  }),
] as Entry<never>[];

/* ── Calendar and system ──────────────────────────────────────────────────── */

const CONNECTIONS = [
  server({ id: 'calendarRead', setting: 'calendar', key: 'calendarEnabled', initial: false, name: (tr) => tr('scon.cal.read'), say: onOff }),
  server({ id: 'calendarRefresh', setting: 'calendar', key: 'calendarRefreshMinutes', initial: DEFAULT_CALENDAR_REFRESH_MINUTES as number, name: (tr) => tr('calendar.refresh'), say: (n, _v, tr) => tr('calendar.minutes', { n }) }),
  server({ id: 'calendarHorizon', setting: 'calendar', key: 'calendarHorizonDays', initial: DEFAULT_CALENDAR_HORIZON_DAYS as number, name: (tr) => tr('calendar.horizon'), say: (n, _v, tr) => tr('calendar.days', { n }) }),
] as Entry<never>[];

const reapOf = (v: SettingsValues) => (v.app ? resolveBrowserStoreReap(v.app) : undefined);
const REAP = resolveBrowserStoreReap({});

const engine = (id: string, key: 'nativeGitStatusEnabled' | 'nativeFileTreeEnabled' | 'rustPtyBridgeEnabled' | 'rustFrontEnabled' | 'rustGateEnabled', words: string) =>
  ({ ...local(id, 'performance', key, onOff), name: (tr: SayKey) => tr(words) });

const SYSTEM = [
  {
    id: 'paneMemory', setting: 'performance', name: (tr: SayKey) => tr('browser.memoryEviction.setting'), initial: DEFAULT_PANE_MEMORY_EVICTION as boolean, say: onOff,
    read: (v: SettingsValues) => v.device.paneMemory,
    write: (value: boolean) => ({ device: { paneMemory: value } }),
  } satisfies Entry<boolean>,
  {
    id: 'browserCacheCleanup', setting: 'performance', name: (tr: SayKey) => tr('browser.storeReap.cache.setting'), initial: REAP.cacheEnabled, say: onOff,
    read: (v: SettingsValues) => reapOf(v)?.cacheEnabled,
    write: (value: boolean) => ({ app: { browserStoreCacheReapEnabled: value === REAP.cacheEnabled ? null : value } }),
    file: { parse: bool, caution: turnsOn('deletes') },
  } satisfies Entry<boolean>,
  {
    id: 'browserAllCleanup', setting: 'performance', name: (tr: SayKey) => tr('browser.storeReap.whole.setting'), initial: REAP.wholeEnabled, say: onOff,
    read: (v: SettingsValues) => reapOf(v)?.wholeEnabled,
    write: (value: boolean) => ({ app: { browserStoreReapEnabled: value === REAP.wholeEnabled ? null : value } }),
    file: { parse: bool, caution: turnsOn('deletes') },
  } satisfies Entry<boolean>,
  {
    id: 'browserCleanupDays', setting: 'performance', name: (tr: SayKey) => tr('settingsSystem.reapDays'), initial: REAP.afterDays, say: daysSay,
    read: (v: SettingsValues) => reapOf(v)?.afterDays,
    write: (value: number) => ({ app: { browserStoreReapAfterDays: value === REAP.afterDays ? null : value } }),
    file: { parse: whole(BROWSER_STORE_REAP_MIN_DAYS, BROWSER_STORE_REAP_MAX_DAYS), caution: lowered('deletes') },
  } satisfies Entry<number>,
  engine('nativeGit', 'nativeGitStatusEnabled', 'perf.nativeGit.setting'),
  engine('nativeFileTree', 'nativeFileTreeEnabled', 'perf.nativeFileTree.setting'),
  engine('rustTerminals', 'rustPtyBridgeEnabled', 'perf.ptyBridge.setting'),
  engine('rustFront', 'rustFrontEnabled', 'perf.rustFront.setting'),
  engine('rustGate', 'rustGateEnabled', 'perf.rustGate.setting'),
] as Entry<never>[];

/** In the order of the index. */
export const REGISTRY = [...APPEARANCE, ...COLUMN, ...NOTICES, ...AGENTS, ...CONNECTIONS, ...SYSTEM] as ReadonlyArray<RegistryEntry<unknown>>;

export interface ChangedValue { entry: RegistryEntry<unknown>; value: unknown }

/** The values that differ from the ones the app starts with. An unread one is not said to be either. */
export function changedValues(values: SettingsValues): ChangedValue[] {
  return REGISTRY.flatMap((entry) => {
    const value = entry.read(values);
    return value === undefined || sameValue(value, entry.initial) ? [] : [{ entry, value }];
  });
}
