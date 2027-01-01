/** When an automation starts, in the person's words. */
import { useMemo } from 'react';
import { useLocale, useT } from '../../hooks/useT';
import type { AutomationItem } from '../../lib/automationList';
import type { ScheduledJob } from '../../lib/scheduledJobs';
import { scheduleWords } from '../Agents/scheduleWords';
import type { Tr } from './automationsUi';

/** The first letter of words that start a line. */
export const sentence = (words: string) => words.charAt(0).toLocaleUpperCase() + words.slice(1);

export function useDateWords() {
  const locale = useLocale();
  return useMemo(() => {
    const parts = { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' } as const;
    const thisYear = new Intl.DateTimeFormat(locale, parts);
    const otherYear = new Intl.DateTimeFormat(locale, { ...parts, year: 'numeric' });
    return (value: string | Date | null) => {
      if (!value) return '';
      const date = new Date(value);
      return (date.getFullYear() === new Date().getFullYear() ? thisYear : otherYear).format(date);
    };
  }, [locale]);
}

/** When a job of Topics fires, in words. */
function useJobRule(): (job: ScheduledJob) => string {
  const tr = useT();
  const when = useDateWords();
  return ({ schedule }) => (schedule.kind === 'cron' ? `${schedule.expr} · ${schedule.tz}` : schedule.kind === 'every' ? tr('sj.everyN', { n: schedule.minutes }) : when(schedule.at));
}

/** A cadence as the person reads it, or null for a rule with no words. */
export function cadence(tr: Tr, schedule: Parameters<typeof scheduleWords>[0]): string | null {
  const { key, params } = scheduleWords(schedule);
  if (key === 'agents.when.custom' || key === 'agents.when.at') return null;
  return tr(key, key === 'agents.when.weekly' ? { ...params, day: tr(`agents.day.${params.day}`) } : params);
}

/** When it starts, in words: the person reads «every day at 9», a rule with no words stays the rule. */
export function useItemWhen(): (item: AutomationItem) => string {
  const tr = useT();
  const rule = useJobRule();
  return (item) => item.hub?.when ?? (item.job ? cadence(tr, item.job.schedule) ?? rule(item.job) : '');
}
