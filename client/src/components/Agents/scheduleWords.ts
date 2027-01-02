/**
 * A job's cadence in words (e.g. "ogni giorno alle 8"), never the raw cron // allow-italian: quoted UI string
 * expression. The shapes people write are spelled out; the rest says how often
 * it starts in a day, or at what time, rather than echoing `0 8 * * 1-5`.
 */
import type { Job } from '../../state/agentRegistry';

export interface ScheduleWords {
  key: `agents.when.${'daily' | 'weekly' | 'everyMinutes' | 'everyHours' | 'hourly' | 'at' | 'custom' | 'workdays' | 'monthly' | 'minutesBetween' | 'hourlyBetween' | 'several' | 'someDays'}`;
  params: Record<string, string | number>;
}

const clock = (hour: number, minute: number) => (minute === 0 ? String(hour) : `${hour}:${String(minute).padStart(2, '0')}`);
const NUMBER = /^\d{1,2}$/;
const said = (key: ScheduleWords['key'], params: ScheduleWords['params'] = {}): ScheduleWords => ({ key, params });

const everyMinutes = (n: number): ScheduleWords => (n === 60 ? said('agents.when.hourly') : n % 60 === 0 ? said('agents.when.everyHours', { n: n / 60 }) : said('agents.when.everyMinutes', { n }));

/** `minute hour day month weekday`, one field at a time. */
function cronWords(expr: string): ScheduleWords {
  const [minute, hour, day, month, weekday, ...more] = expr.trim().split(/\s+/);
  if (!weekday || more.length > 0) return said('agents.when.custom');
  const anyDay = day === '*' && month === '*' && weekday === '*';
  const step = /^(?:\*|0)\/(\d{1,2})$/.exec(minute!);
  if (hour === '*') {
    if (!anyDay) return said('agents.when.several');
    return step ? everyMinutes(Number(step[1])) : NUMBER.test(minute!) ? said('agents.when.hourly') : said('agents.when.several');
  }
  const hours = /^(?:\*|0)\/(\d{1,2})$/.exec(hour!);
  if (hours && anyDay && NUMBER.test(minute!)) return everyMinutes(Number(hours[1]) * 60);
  const between = /^(\d{1,2})-(\d{1,2})$/.exec(hour!);
  if (between && anyDay) {
    const span = { from: Number(between[1]), to: Number(between[2]) };
    if (step) return said('agents.when.minutesBetween', { n: Number(step[1]), ...span });
    if (NUMBER.test(minute!)) return said('agents.when.hourlyBetween', span);
  }
  if (!NUMBER.test(hour!) || !NUMBER.test(minute!)) return said('agents.when.several');
  const time = clock(Number(hour), Number(minute));
  if (anyDay) return said('agents.when.daily', { time });
  if (day === '*' && month === '*') {
    if (/^[0-7]$/.test(weekday)) return said('agents.when.weekly', { day: Number(weekday) % 7, time });
    if (weekday === '1-5') return said('agents.when.workdays', { time });
  }
  if (NUMBER.test(day!) && month === '*' && weekday === '*') return said('agents.when.monthly', { n: Number(day), time });
  return said('agents.when.someDays', { time });
}

export function scheduleWords(raw: Job['rawSchedule']): ScheduleWords {
  if (raw?.kind === 'every' && raw.minutes) return everyMinutes(raw.minutes);
  if (raw?.kind === 'at' && raw.at) return said('agents.when.at', { when: raw.at.replace('T', ' ') });
  if (raw?.kind === 'cron' && raw.expr) return cronWords(raw.expr);
  return said('agents.when.custom');
}
