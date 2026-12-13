/**
 * The clock of «Account e quote» (hub-smistamento, HUBBR-10): «gio 10/12 10:00»,
 * «gio 10/12» and «09:00» in the user's language, built once per language.
 * A reset carries the whole date: a weekday alone is ambiguous a week ahead.
 * Two-digit hours, as the hub writes its own times («ven 11/12 00:00»): one
 * card mixes both, and «0:00» beside «13:00» read as two different clocks.
 */
import { useMemo } from 'react';

export type Clock = ReturnType<typeof useClock>;

export function useClock(locale: string) {
  return useMemo(() => {
    const tag = locale === 'en' ? 'en-GB' : 'it-IT';
    const time = new Intl.DateTimeFormat(tag, { hour: '2-digit', minute: '2-digit' });
    const weekday = new Intl.DateTimeFormat(tag, { weekday: 'short' });
    const dayMonth = new Intl.DateTimeFormat(tag, { day: '2-digit', month: '2-digit' });
    const day = (ms: number) => `${weekday.format(ms).replace('.', '')} ${dayMonth.format(ms)}`;
    return { time: (ms: number) => time.format(ms), day, dayTime: (ms: number) => `${day(ms)} ${time.format(ms)}` };
  }, [locale]);
}
