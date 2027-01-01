/**
 * HOW MANY TIMES IN A ROW A JOB OF TOPICS FAILED, and since when, from its last
 * rounds: the attention row that puts it on the bell says only that the last
 * one did. A round at work, missed or cancelled says nothing either way, as in
 * the server's own count. Pure.
 */
import './i18n-bell-words';
import { bellStartLabel } from './bellTime';
import type { JobRun } from './scheduledJobs';

const FAILED = new Set(['error', 'timeout', 'failed_to_start', 'interrupted']);

export interface FailedRounds {
  times: number;
  /** The history read ends before the streak does: at least that many. */
  atLeast: boolean;
  /** When the first of them was. */
  since: number | null;
}

/** `runs`: the newest first. */
export function failedRounds(runs: readonly Pick<JobRun, 'status' | 'scheduledFor' | 'startedAt' | 'finishedAt'>[]): FailedRounds {
  const counted = runs.filter((run) => run.status === 'ok' || FAILED.has(run.status));
  const good = counted.findIndex((run) => run.status === 'ok');
  const streak = good < 0 ? counted : counted.slice(0, good);
  const first = streak.at(-1);
  const at = first ? Date.parse(first.finishedAt ?? first.startedAt ?? first.scheduledFor) : NaN;
  return { times: streak.length, atLeast: good < 0 && runs.length >= ROUNDS_READ, since: Number.isNaN(at) ? null : at };
}

/** How many rounds of a job are read for it. */
export const ROUNDS_READ = 20;

/** «Failed 3 times, first: yesterday», one line on a phone; null when one round alone failed, which has words of its own. */
export function failureWords(rounds: FailedRounds | null, tr: (key: string, vars?: Record<string, string | number>) => string, locale: string, now: number): string | null {
  if (!rounds || rounds.times < 2) return null;
  const key = rounds.since === null ? (rounds.atLeast ? 'atLeast' : 'times') : rounds.atLeast ? 'firstAtLeast' : 'first';
  return tr(`bell.failed.${key}`, { n: rounds.times, ...(rounds.since !== null && { when: bellStartLabel(rounds.since, now, tr, locale) }) });
}
