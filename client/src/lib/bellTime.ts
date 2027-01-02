/** The words a time of the bell needs: the panel passes its `tr`, a test a stub. */
type Translate = (key: string, vars?: Record<string, string | number>) => string;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * The time of a row under its day's heading, where the day is already said:
 * minutes under an hour, then the clock. One rule for every row of History,
 * whoever wrote it: two of them side by side read as two different things.
 */
export function bellTimeUnderDay(at: number, now: number, tr: Translate, locale?: string): string {
  const ago = now - at;
  if (ago < MINUTE) return tr('bell.time.now');
  if (ago < HOUR) return tr('bell.time.min', { n: Math.floor(ago / MINUTE) });
  return new Date(at).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false });
}

/** When something started, in a sentence: the clock today, «yesterday», then the date. Never «4 min», which reads as how long ago the last one was. */
export function bellStartLabel(at: number, now: number, tr: Translate, locale?: string): string {
  const clock = new Date(at).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false });
  return new Date(at).toDateString() === new Date(now).toDateString() ? clock : bellTimeLabel(at, Math.max(now, at + HOUR), tr, locale);
}

/**
 * The time of a row, as the mockup writes it: "now" under a minute, "4 min"
 * under an hour, the clock ("21:26") the same day, "yesterday", then the date.
 */
export function bellTimeLabel(at: number, now: number, tr: Translate, locale?: string): string {
  const day = (t: number) => new Date(t).toDateString();
  if (now - at < HOUR || day(at) === day(now)) return bellTimeUnderDay(at, now, tr, locale);
  if (day(at) === day(now - 86_400_000)) return tr('bell.time.yesterday');
  return new Date(at).toLocaleDateString(locale, { day: 'numeric', month: 'short' });
}
