/**
 * WRITING several values at once: one patch per place, so that a registered key
 * asks for one signature for the notices and one for the server's settings, and
 * the way back (`inversePatch`) is taken from what was there before.
 */
import { NOTICE_TYPES, type NoticeType } from '../../../../../shared/notice-routing';
import type { AppSettings, ThemeMode } from '../../../types';
import type { AppBehaviorSettings } from '../../../lib/api';
import type { NoticePreferencePatch } from '../../../lib/apiNotices';
import { CAP_FIELDS } from './registry';
import type { ColumnValues, DeviceValues, MediaRule, ReadableSettings, SettingsPatch, SettingsValues } from './model';

/** Where each part of a patch goes. */
export interface Writers {
  notices(changes: Partial<Record<NoticeType, NoticePreferencePatch>>): Promise<unknown>;
  app(patch: Partial<AppBehaviorSettings>): Promise<unknown>;
  /** The whole rule: a partial one would put the other fields back to their first values. */
  cleanup(rule: MediaRule): Promise<unknown>;
  readable(patch: Partial<ReadableSettings>): Promise<unknown>;
  local(patch: Partial<AppSettings>): void;
  theme(mode: ThemeMode): void;
  column(patch: Partial<ColumnValues>): void;
  device(patch: Partial<DeviceValues>): void;
}

function mergeNotice(a: NoticePreferencePatch = {}, b: NoticePreferencePatch): NoticePreferencePatch {
  return { ...a, ...b, ...(a.sound || b.sound ? { sound: { ...a.sound, ...b.sound } } : {}) } as NoticePreferencePatch;
}

export function mergePatches(patches: readonly SettingsPatch[], values: SettingsValues): SettingsPatch {
  const out: SettingsPatch = {};
  for (const patch of patches) {
    if (patch.local) out.local = { ...out.local, ...patch.local };
    if (patch.theme) out.theme = patch.theme;
    if (patch.column) out.column = { ...out.column, ...patch.column };
    if (patch.device) out.device = { ...out.device, ...patch.device };
    if (patch.app) out.app = { ...out.app, ...patch.app };
    if (patch.cleanup) out.cleanup = { ...out.cleanup, ...patch.cleanup };
    if (patch.readable) out.readable = { ...out.readable, ...patch.readable };
    for (const type of NOTICE_TYPES) {
      const next = patch.notices?.[type];
      if (next) out.notices = { ...out.notices, [type]: mergeNotice(out.notices?.[type], next) };
    }
  }
  // Ceilings written in money: a percentage takes the three with it, as on the page.
  if (out.app && values.app?.subagentCapUnit === 'currency' && CAP_FIELDS.some((f) => f in out.app!)) {
    const app = out.app;
    app.subagentCapUnit = null;
    for (const field of CAP_FIELDS) if (!(field in app)) app[field] = null;
  }
  return out;
}

const pick = <T extends object>(before: T, patch: object): Partial<T> =>
  Object.fromEntries(Object.keys(patch).map((k) => [k, (before as Record<string, unknown>)[k]])) as Partial<T>;

/** The patch that puts back exactly what `patch` is about to change. */
export function inversePatch(patch: SettingsPatch, before: SettingsValues): SettingsPatch {
  const out: SettingsPatch = {};
  if (patch.local) out.local = pick(before.local, patch.local);
  if (patch.theme) out.theme = before.theme;
  if (patch.column) out.column = pick(before.column, patch.column);
  if (patch.device) out.device = pick(before.device, patch.device);
  if (patch.app && before.app) out.app = pick(before.app, patch.app);
  if (patch.cleanup && before.cleanup) out.cleanup = pick(before.cleanup, patch.cleanup);
  if (patch.readable && before.readable) out.readable = pick(before.readable, patch.readable);
  for (const type of NOTICE_TYPES) {
    const change = patch.notices?.[type];
    const was = before.notices?.types[type];
    if (!change || !was) continue;
    const back = pick(was, change) as NoticePreferencePatch;
    if (change.sound) back.sound = pick(was.sound, change.sound);
    out.notices = { ...out.notices, [type]: back };
  }
  return out;
}

export interface WriteOutcome {
  /** The way back from what did land; empty when nothing did. */
  undo: SettingsPatch;
  failed: boolean;
}

/**
 * The server's parts first, and in this device only if they all landed: a
 * refused signature must not leave half of the choices applied here.
 */
export async function writePatch(patch: SettingsPatch, before: SettingsValues, writers: Writers): Promise<WriteOutcome> {
  const back = inversePatch(patch, before);
  const undo: SettingsPatch = {};
  try {
    if (patch.notices) { await writers.notices(patch.notices); undo.notices = back.notices; }
    if (patch.app) { await writers.app(patch.app); undo.app = back.app; }
    if (patch.cleanup && before.cleanup) { await writers.cleanup({ ...before.cleanup, ...patch.cleanup }); undo.cleanup = back.cleanup; }
    if (patch.readable) { await writers.readable(patch.readable); undo.readable = back.readable; }
  } catch {
    return { undo, failed: true };
  }
  if (patch.local) { writers.local(patch.local); undo.local = back.local; }
  if (patch.theme) { writers.theme(patch.theme); undo.theme = back.theme; }
  if (patch.column) { writers.column(patch.column); undo.column = back.column; }
  if (patch.device) { writers.device(patch.device); undo.device = back.device; }
  return { undo, failed: false };
}
