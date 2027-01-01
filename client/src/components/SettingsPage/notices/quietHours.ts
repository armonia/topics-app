/** The quiet hours as the page shows them: one window for the types that have it, and who still sounds inside it. */
import { NOTICE_TYPES, type NoticeType } from '../../../../../shared/notice-routing';
import type { NoticePreferenceView } from '../../../lib/apiNotices';

export type Preferences = Partial<Record<NoticeType, NoticePreferenceView>>;

export const QUIET_START = { from: '22:00', to: '08:00' } as const;

export interface QuietView {
  from: string;
  to: string;
  /** The types that keep quiet inside the window. */
  quiet: NoticeType[];
  /** The types with a sound that is heard all the same. */
  heard: NoticeType[];
}

/** Null while no type has quiet hours. */
export function quietView(preferences: Preferences): QuietView | null {
  const quiet = NOTICE_TYPES.filter((type) => preferences[type]?.sound.quietHours);
  const hours = quiet.length > 0 ? preferences[quiet[0]!]!.sound.quietHours! : null;
  if (!hours) return null;
  return { from: hours.from, to: hours.to, quiet, heard: NOTICE_TYPES.filter((type) => !quiet.includes(type) && preferences[type]?.sound.on) };
}

/** Is the hour that starts at `hour` inside the window? It may cross midnight. */
export function isQuietHour(hour: number, from: string, to: string): boolean {
  const [start, end] = [Number(from.slice(0, 2)), Number(to.slice(0, 2))];
  return start < end ? hour >= start && hour < end : hour >= start || hour < end;
}

/**
 * The zone the hours are read in: none on the computer that keeps the data,
 * whose clock the server reads each time, so a trip moves them with it; the
 * device's own when Topics runs elsewhere.
 */
export function quietZone(origin: string, deviceZone: string): string | null {
  return !origin.startsWith('http') || /\/\/(localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(origin) ? null : deviceZone;
}
