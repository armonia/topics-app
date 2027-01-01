import '../../lib/i18n-settings-parts-words';
import {
  CALENDAR_HORIZON_CHOICES,
  CALENDAR_REFRESH_CHOICES,
  DEFAULT_CALENDAR_HORIZON_DAYS,
  DEFAULT_CALENDAR_REFRESH_MINUTES,
} from '../../../../shared/calendar';
import type { useT } from '../../hooks/useT';
import type { useCalendarSettings } from './useCalendarSettings';

export interface CalendarDial {
  label: string;
  hint: string;
  value: number;
  options: Array<{ value: string; label: string }>;
  onChange: (value: string) => void;
}

/** The two closed choices of the feed, one source for the panel and the Settings page.
 *  Not free numbers: "every minute" written by hand would hammer the provider. */
export function calendarDials(
  { settings, patch }: Pick<ReturnType<typeof useCalendarSettings>, 'settings' | 'patch'>, t: ReturnType<typeof useT>,
): CalendarDial[] {
  return [
    {
      label: t('calendar.refresh'),
      hint: t('calendar.refresh.hint'),
      value: settings?.calendarRefreshMinutes ?? DEFAULT_CALENDAR_REFRESH_MINUTES,
      options: CALENDAR_REFRESH_CHOICES.map((m) => ({ value: String(m), label: t('calendar.minutes', { n: String(m) }) })),
      onChange: (v) => { void patch({ calendarRefreshMinutes: Number(v) }); },
    },
    {
      label: t('calendar.horizon'),
      hint: t('calendar.horizon.hint'),
      value: settings?.calendarHorizonDays ?? DEFAULT_CALENDAR_HORIZON_DAYS,
      options: CALENDAR_HORIZON_CHOICES.map((d) => ({ value: String(d), label: t('calendar.days', { n: String(d) }) })),
      onChange: (v) => { void patch({ calendarHorizonDays: Number(v) }); },
    },
  ];
}
