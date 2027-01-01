/**
 * The shapes behind «Changed», «Export» and «Import»: what was read, what a
 * write carries, and one registry entry per value (`registry.ts`).
 */
import type { NoticeType } from '../../../../../shared/notice-routing';
import type { AppSettings, ThemeMode } from '../../../types';
import type { SidebarViewMode } from '../../../hooks/useSidebarState';
import type { AppBehaviorSettings } from '../../../lib/api';
import type { NoticePreferencePatch, NoticePreferenceView } from '../../../lib/apiNotices';

export type SayKey = (key: string, vars?: Record<string, string | number>) => string;

export interface MediaRule { enabled: boolean; proofDays: number; videoDays: number; dedupe: boolean; junkFolders: boolean }
export interface ReadableSettings { fallbackEnabled: boolean; model: string }
export interface NoticesValues { types: Partial<Record<NoticeType, NoticePreferenceView>>; ownSound: string | null }
/** The engines and models this installation offers, by engine name. */
export type ModelCatalog = Record<string, { label: string; models: ReadonlyArray<{ value: string; label: string }> }>;

export interface ColumnValues { viewMode: SidebarViewMode; showArchived: boolean }
export interface DeviceValues { paneMemory: boolean }

/** Everything the registry reads, at one moment. A `null` source is not read yet, or was not answered. */
export interface SettingsValues {
  local: AppSettings;
  theme: ThemeMode;
  column: ColumnValues;
  device: DeviceValues;
  app: AppBehaviorSettings | null;
  notices: NoticesValues | null;
  cleanup: MediaRule | null;
  readable: ReadableSettings | null;
  catalog: ModelCatalog | null;
}

/** One write, grouped by where it goes: each place is written once. */
export interface SettingsPatch {
  local?: Partial<AppSettings>;
  theme?: ThemeMode;
  column?: Partial<ColumnValues>;
  device?: Partial<DeviceValues>;
  app?: Partial<AppBehaviorSettings>;
  notices?: Partial<Record<NoticeType, NoticePreferencePatch>>;
  cleanup?: Partial<MediaRule>;
  readable?: Partial<ReadableSettings>;
}

/** Why a value of a file arrives not ticked. */
export type Caution = 'deletes' | 'spends' | 'fillsDisk' | 'runsLonger' | 'archives';
/** Something to say about a value before it is applied. */
export type FileNote = 'ownSoundMissing' | 'ownSoundHere';

export interface FromFile<V> { value: V; note?: FileNote }

export interface RegistryEntry<V = unknown> {
  /** The name of the value, in the file too. */
  id: string;
  /** The setting of the page it leads to (`settingsNav`). */
  setting: string;
  name(tr: SayKey): string;
  /** The value nobody chose. */
  initial: V;
  /** `undefined`: its source was not read. */
  read(values: SettingsValues): V | undefined;
  write(value: V, values: SettingsValues): SettingsPatch;
  say(value: V, values: SettingsValues, tr: SayKey): string;
  /** The first value in words, where saying it in full would not fit on the mark. */
  sayInitial?(tr: SayKey): string;
  /** Absent: the value never enters a file, and a file cannot set it. */
  file?: {
    /** The value a file holds, checked; null when it is not one this installation accepts. */
    parse(raw: unknown, values: SettingsValues): FromFile<V> | null;
    /** A reason to leave it unticked, comparing what is in force with what the file asks. */
    caution?(now: V, next: V): Caution | null;
    /** True when what is in force here cannot be said in a file. */
    omit?(values: SettingsValues): boolean;
  };
}

/** Deep equality of the plain data a value is made of. */
export function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((k) => Object.hasOwn(b, k) && sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}
