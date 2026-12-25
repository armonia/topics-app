/** When an automation starts, in the person's words. */
import { useMemo } from 'react';
import { useLocale, useT } from '../../hooks/useT';
import type { AutomationItem } from '../../lib/automationList';
import type { ScheduledJob } from '../../lib/scheduledJobs';
import { scheduleWords as dailyWords } from '../Agents/scheduleWords';

/** The first letter of words that start a line. */
export const sentence = (words: string) => words.charAt(0).toLocaleUpperCase() + words.slice(1);

export function useDateWords() {
  const locale = useLocale();
  return useMemo(() => {
    const format = new Intl.DateTimeFormat(locale, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    return (value: string | Date | null) => (value ? format.format(new Date(value)) : '');
  }, [locale]);
}

/** When a job of Topics fires, in words. */
function useJobRule(): (job: ScheduledJob) => string {
  const tr = useT();
  const when = useDateWords();
  return ({ schedule }) => (schedule.kind === 'cron' ? `${schedule.expr} · ${schedule.tz}` : schedule.kind === 'every' ? tr('sj.everyN', { n: schedule.minutes }) : when(schedule.at));
}

/** When it starts, in words: the person reads «every day at 9», a rule with no words stays the rule. */
export function useItemWhen(): (item: AutomationItem) => string {
  const tr = useT();
  const rule = useJobRule();
  return (item) => {
    if (item.hub?.when) return item.hub.when;
    if (!item.job) return '';
    const words = dailyWords(item.job.schedule);
    if (words.key === 'agents.when.custom' || words.key === 'agents.when.at') return rule(item.job);
    return tr(words.key, words.key === 'agents.when.weekly' ? { ...words.params, day: tr(`agents.day.${words.params.day}`) } : words.params);
  };
}
