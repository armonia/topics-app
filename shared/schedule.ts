/**
 * The one place that knows what a schedule means (rule R2 of the scheduled-jobs
 * engine). Server, client (preview of the next occurrences) and validation all
 * import it, so the three cannot drift. No dependency: a 5-field cron parser plus
 * `every` and `at`.
 */

export type JobSchedule =
  | { kind: 'cron'; expr: string; tz: string }
  | { kind: 'every'; minutes: number }
  | { kind: 'at'; at: string };

/**
 * The zone value that means "wherever the user is": it is stored as the word
 * `local` and turned into a real zone name at EVERY calculation, never once at
 * creation. A recurrence saved as a fixed name freezes the zone of the day it
 * was written, and a laptop that crosses a border would keep running it on the
 * old wall clock. A fixed name stays possible, for work that belongs to a
 * customer's calendar.
 */
export const LOCAL_TIME_ZONE = 'local';

/** Turns "the user's zone" into a zone name, now. The server injects `deviceTimeZone()`. */
export type ZoneResolver = () => string;

/**
 * Resolver for code that runs in the browser or anywhere without access to the
 * user's settings: the zone this runtime resolves, or UTC. The server does not
 * use this: it injects its own `deviceTimeZone()`, which is re-read on every
 * call and so follows the machine across a border (the runtime's own answer is
 * cached for the life of the process).
 */
export function fallbackTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/** True for the "follows the user" value, whatever its case or padding. */
export function isLocalZone(tz: string): boolean {
  return tz.trim().toLowerCase() === LOCAL_TIME_ZONE;
}

/** The real zone name behind a schedule's `tz`: `local` goes through the resolver, a name is kept. */
export function resolveZone(tz: string, resolveLocal: ZoneResolver = fallbackTimeZone): string {
  return isLocalZone(tz) ? resolveLocal() : tz;
}

/**
 * The zone a schedule's next occurrence is calculated in, to be saved next to
 * `next_run_at`: the resolved zone for a `local` cron, `null` for anything the
 * zone cannot change (a fixed name, `every`, `at`).
 */
export function zoneUsedBy(schedule: JobSchedule, resolveLocal: ZoneResolver = fallbackTimeZone): string | null {
  return schedule.kind === 'cron' && isLocalZone(schedule.tz) ? resolveLocal() : null;
}

/** First run of a new `every` job: creation + min(N, this). */
export const EVERY_FIRST_RUN_CAP_MINUTES = 5;

export class ScheduleError extends Error {}

const FIELDS = [
  { min: 0, max: 59 }, { min: 0, max: 23 }, { min: 1, max: 31 },
  { min: 1, max: 12 }, { min: 0, max: 7 },
] as const;

function parseCron(expression: string): Set<number>[] {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) throw new ScheduleError('A cron rule needs five fields.');
  return parts.map((part, index) => {
    const { min, max } = FIELDS[index];
    const values = new Set<number>();
    for (const term of part.split(',')) {
      const [rangeText, stepText] = term.split('/');
      if (term.split('/').length > 2 || (stepText && !/^\d+$/.test(stepText))) throw new ScheduleError('Invalid cron field.');
      const step = stepText ? Number(stepText) : 1;
      if (step < 1) throw new ScheduleError('The cron step must be positive.');
      let start: number; let end: number;
      if (rangeText === '*') { start = min; end = max; }
      else if (/^\d+$/.test(rangeText)) { start = Number(rangeText); end = term.includes('/') ? max : start; }
      else {
        const range = /^(\d+)-(\d+)$/.exec(rangeText);
        if (!range) throw new ScheduleError('Invalid cron field.');
        start = Number(range[1]); end = Number(range[2]);
      }
      if (start < min || end > max || start > end) throw new ScheduleError('Cron value out of range.');
      for (let value = start; value <= end; value += step) values.add(value);
    }
    if (index === 4 && values.has(7)) values.add(0);
    if (!values.size) throw new ScheduleError('Empty cron field.');
    return values;
  });
}

function zonedDateParts(instant: Date, clockFormat: Intl.DateTimeFormat) {
  const parts = clockFormat.formatToParts(instant);
  const get = (type: string) => Number(parts.find(part => part.type === type)?.value ?? '0');
  return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour'), minute: get('minute') };
}

function clockFormatFor(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: 'numeric', day: 'numeric', weekday: 'short',
    hour: 'numeric', minute: 'numeric', hourCycle: 'h23',
  });
}

/**
 * First minute strictly after `after` that matches a 5-field cron in `timeZone`.
 * `timeZone` may be `local`: it is resolved by `resolveLocal` on this very call.
 */
export function nextCronOccurrence(expression: string, timeZone: string, after: Date, resolveLocal?: ZoneResolver): Date {
  let parsed: Set<number>[];
  let clockFormat: Intl.DateTimeFormat;
  try {
    parsed = parseCron(expression);
    clockFormat = clockFormatFor(resolveZone(timeZone, resolveLocal));
  } catch (error) {
    if (error instanceof ScheduleError) throw error;
    throw new ScheduleError('Invalid time zone or cron rule.');
  }
  const afterLocal = zonedDateParts(after, clockFormat);
  const firstDate = new Date(Date.UTC(afterLocal.year, afterLocal.month - 1, afterLocal.day) - 86_400_000);
  const [minutes, hours, days, months, weekdays] = parsed;
  const fieldsText = expression.trim().split(/\s+/);
  const anyDay = fieldsText[2] === '*';
  const anyWeekday = fieldsText[4] === '*';
  for (let offsetDay = 0; offsetDay <= 8 * 366 + 3; offsetDay++) {
    const date = new Date(firstDate.getTime() + offsetDay * 86_400_000);
    const year = date.getUTCFullYear(); const month = date.getUTCMonth() + 1; const day = date.getUTCDate();
    const weekday = date.getUTCDay();
    if (!months.has(month)) continue;
    const dateMatches = days.has(day); const weekdayMatches = weekdays.has(weekday);
    if (!(anyDay ? weekdayMatches : anyWeekday ? dateMatches : dateMatches || weekdayMatches)) continue;

    // Sample nearby offsets to handle DST transitions without scanning every minute.
    const wallNoon = Date.UTC(year, month - 1, day, 12);
    const offsets = new Set<number>();
    for (let delta = -36; delta <= 36; delta += 6) {
      const sample = new Date(wallNoon + delta * 3_600_000);
      const local = zonedDateParts(sample, clockFormat);
      const sampleMinute = Math.floor(sample.getTime() / 60_000) * 60_000;
      offsets.add(Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute) - sampleMinute);
    }

    let first: number | null = null;
    for (const hour of hours) for (const minute of minutes) for (const zoneOffset of offsets) {
      const timestamp = Date.UTC(year, month - 1, day, hour, minute) - zoneOffset;
      if (timestamp <= after.getTime() || (first !== null && timestamp >= first)) continue;
      const candidate = new Date(timestamp);
      const local = zonedDateParts(candidate, clockFormat);
      if (local.year === year && local.month === month && local.day === day && local.hour === hour && local.minute === minute) first = timestamp;
    }
    if (first !== null) return new Date(first);
  }
  throw new ScheduleError('The rule has no run in the next eight years.');
}

/**
 * True when `instant` is the SECOND pass over a wall-clock time that happens twice
 * (the clocks go back): the same local hour and minute were already on the clock
 * 30 or 60 minutes earlier. The occurrence key is the UTC instant, so the two
 * passes are different keys; this explicit check is what keeps a daily job at
 * 02:30 from running twice on the night the hour repeats (R5).
 */
export function isRepeatedWallTime(timeZone: string, instant: Date, resolveLocal?: ZoneResolver): boolean {
  const clockFormat = clockFormatFor(resolveZone(timeZone, resolveLocal));
  const wall = (date: Date) => {
    const p = zonedDateParts(date, clockFormat);
    return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
  };
  const here = wall(instant);
  return [30, 60].some(minutes => wall(new Date(instant.getTime() - minutes * 60_000)) === here);
}

/** Throws a ScheduleError when the schedule cannot run; `at` in the past only when `rejectPast`. */
export function validateSchedule(value: unknown, options: { now?: Date; rejectPast?: boolean; requireZone?: boolean; resolveLocal?: ZoneResolver } = {}): JobSchedule {
  if (!value || typeof value !== 'object') throw new ScheduleError('Schedule missing.');
  const s = value as Record<string, unknown>;
  if (s.kind === 'cron') {
    if (typeof s.expr !== 'string') throw new ScheduleError('The cron rule is required.');
    if (s.tz !== undefined && typeof s.tz !== 'string') throw new ScheduleError('Invalid time zone.');
    if (options.requireZone && !s.tz) throw new ScheduleError('Invalid time zone.');
    // No zone given means "follows the user": it is stored as `local`, not as the name of today's zone.
    const given = (s.tz as string | undefined)?.trim();
    const tz = !given || isLocalZone(given) ? LOCAL_TIME_ZONE : given;
    const cronText = s.expr.trim();
    nextCronOccurrence(cronText, tz, options.now ?? new Date(), options.resolveLocal);
    return { kind: 'cron', expr: cronText, tz };
  }
  if (s.kind === 'every') {
    if (typeof s.minutes !== 'number' || !Number.isInteger(s.minutes) || s.minutes < 1) throw new ScheduleError('minutes must be a whole number above 0');
    return { kind: 'every', minutes: s.minutes };
  }
  if (s.kind === 'at') {
    const parsed = typeof s.at === 'string' ? Date.parse(s.at) : Number.NaN;
    if (Number.isNaN(parsed)) throw new ScheduleError('at must be a date and time');
    if (options.rejectPast && parsed <= (options.now ?? new Date()).getTime()) throw new ScheduleError('An `at` time in the past cannot be created.');
    return { kind: 'at', at: new Date(parsed).toISOString() };
  }
  throw new ScheduleError('Unknown schedule kind.');
}

/** The occurrence after `after` (`every` counts from `after`; a spent `at` has none). */
export function nextOccurrence(schedule: JobSchedule, after: Date, resolveLocal?: ZoneResolver): Date | null {
  if (schedule.kind === 'cron') return nextCronOccurrence(schedule.expr, schedule.tz, after, resolveLocal);
  if (schedule.kind === 'every') return new Date(after.getTime() + schedule.minutes * 60_000);
  const at = new Date(schedule.at);
  return at.getTime() > after.getTime() ? at : null;
}

/** When a brand new job first runs. */
export function firstOccurrence(schedule: JobSchedule, now: Date, resolveLocal?: ZoneResolver): Date | null {
  if (schedule.kind === 'every') return new Date(now.getTime() + Math.min(schedule.minutes, EVERY_FIRST_RUN_CAP_MINUTES) * 60_000);
  return nextOccurrence(schedule, now, resolveLocal);
}


/** A one-time schedule whose instant is gone: nothing can switch it on any more, so nothing of it waits (AUTO-05). */
export const isSpentOneTime = (schedule: JobSchedule, at: Date): boolean => schedule.kind === "at" && Date.parse(schedule.at) <= at.getTime();
