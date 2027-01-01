/**
 * THE FILE that carries the settings to another computer: a name, a version and
 * one value per entry of the registry. Keys, logins, accounts, addresses,
 * people, devices and everything of one computer have no entry that enters it,
 * so a file written by someone else cannot set them.
 */
import { NOTICE_TYPES } from '../../../../../shared/notice-routing';
import { REGISTRY } from './registry';
import { sameValue, type Caution, type FileNote, type RegistryEntry, type SettingsValues } from './model';

export const FILE_FORMAT = 'topics-settings';
export const FILE_VERSION = 1;
/** A full export is a few kilobytes: anything far past it is not ours. */
export const FILE_MAX_BYTES = 64 * 1024;
/** How many foreign names are said back, and how long each may be. */
const NAMED_MAX = 20;
const NAME_MAX = 40;

const IN_FILE = new Map(REGISTRY.filter((e) => e.file).map((e) => [e.id, e]));

export function buildSettingsFile(values: SettingsValues): string {
  const settings: Record<string, unknown> = {};
  for (const entry of IN_FILE.values()) {
    const value = entry.read(values);
    if (value !== undefined && !entry.file!.omit?.(values)) settings[entry.id] = value;
  }
  return JSON.stringify({ format: FILE_FORMAT, version: FILE_VERSION, settings }, null, 2);
}

export interface ImportRow {
  entry: RegistryEntry<unknown>;
  now: unknown;
  next: unknown;
  /** Set: the row arrives not ticked, and this says why. */
  caution: Caution | null;
  note?: FileNote;
}

export interface ImportPlan {
  rows: ImportRow[];
  /** Names this version does not know, the first ones; `unknownCount` is all of them. */
  unknown: string[];
  unknownCount: number;
  /** Entries whose value is not one of those accepted here. */
  refused: RegistryEntry<unknown>[];
  /** Entries that use a sound of one's own, which does not travel. */
  missingSound: RegistryEntry<unknown>[];
}

export type FileProblem = 'tooBig' | 'unreadable' | 'foreign' | 'newer';

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const shortName = (s: string) => (s.length > NAME_MAX ? `${s.slice(0, NAME_MAX)}…` : s);

/** What applying the file would change: only the values that differ from the ones in force. */
export function planImport(text: string, values: SettingsValues): ImportPlan | { problem: FileProblem } {
  if (new TextEncoder().encode(text).length > FILE_MAX_BYTES) return { problem: 'tooBig' };
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return { problem: 'unreadable' }; }
  if (!isRecord(parsed) || parsed.format !== FILE_FORMAT || !isRecord(parsed.settings)) return { problem: 'foreign' };
  if (parsed.version !== FILE_VERSION) return { problem: typeof parsed.version === 'number' && parsed.version > FILE_VERSION ? 'newer' : 'foreign' };

  const plan: ImportPlan = { rows: [], unknown: [], unknownCount: 0, refused: [], missingSound: [] };
  for (const [id, raw] of Object.entries(parsed.settings)) {
    const entry = IN_FILE.get(id);
    if (!entry) {
      plan.unknownCount += 1;
      if (plan.unknown.length < NAMED_MAX) plan.unknown.push(shortName(id));
      continue;
    }
    const now = entry.read(values);
    // Equal to what is in force: nothing to change, whatever the checks would say of it.
    if (now === undefined || sameValue(raw, now)) continue;
    const read = entry.file!.parse(raw, values);
    if (!read) { plan.refused.push(entry); continue; }
    if (read.note === 'ownSoundMissing') plan.missingSound.push(entry);
    if (sameValue(read.value, now)) continue;
    plan.rows.push({ entry, now, next: read.value, caution: entry.file!.caution?.(now, read.value) ?? null, note: read.note });
  }
  // The order of the page, not of whoever wrote the file.
  const order = new Map(REGISTRY.map((e, i) => [e.id, i]));
  plan.rows.sort((a, b) => order.get(a.entry.id)! - order.get(b.entry.id)!);
  return plan;
}

/** The sources a file cannot be written or judged without: while one is missing, neither gesture is offered. */
export function fileReady(values: SettingsValues): boolean {
  return values.app !== null && values.cleanup !== null && values.notices !== null && values.catalog !== null
    && NOTICE_TYPES.every((type) => values.notices!.types[type]);
}
