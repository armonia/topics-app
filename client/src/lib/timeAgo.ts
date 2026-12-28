/** «20 minutes ago», «yesterday»: how long since an instant, in the app's language. */
import { resolveLocale } from './i18n';
import { loadSettings } from './settings';

const STEPS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['minute', 60_000], ['hour', 3_600_000], ['day', 86_400_000], ['week', 7 * 86_400_000], ['month', 30 * 86_400_000], ['year', 365 * 86_400_000],
];

/** One per language: building it costs more than using it. */
const formats = new Map<string, Intl.RelativeTimeFormat>();
function formatOf(locale: string, style: 'long' | 'short'): Intl.RelativeTimeFormat {
  let format = formats.get(locale + style);
  if (!format) formats.set(locale + style, format = new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style }));
  return format;
}

export function timeAgo(at: number, now: number = Date.now(), locale: string = resolveLocale(loadSettings().language), style: 'long' | 'short' = 'long'): string {
  const format = formatOf(locale, style);
  const past = Math.max(0, now - at);
  // A calendar day, not 24 hours: seen last night is «yesterday» this morning.
  if (past >= STEPS[1][1] && past < STEPS[2][1] && new Date(at).getDate() !== new Date(now).getDate()) return format.format(-1, 'day');
  let [unit, size] = STEPS[0];
  for (const [u, s] of STEPS) if (past >= s) [unit, size] = [u, s];
  const amount = Math.floor(past / size);
  return amount === 0 ? format.format(0, 'second') : format.format(-amount, unit);
}
