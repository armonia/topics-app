/**
 * THE WORDS OF THE HEAT SIGNAL: why work waits and when it resumes, the same
 * for the board chip and the chat line, on the Mac and on the phone.
 */
import type { HeatSnapshot } from '../../../../shared/machine-heat';
import { whenLabel } from './brakeText';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

export function heatView(heat: HeatSnapshot, nowMs: number, tr: Translate, locale: string): { why: string; when: string } {
  const { cause } = heat;
  const job = cause ? (cause.project ? tr('heat.job.project', { name: cause.name, project: cause.project }) : cause.name) : null;
  const why = job ? tr('heat.whyJob', { machine: heat.machine, job }) : tr('heat.why', { machine: heat.machine });
  // A time only when the server has one from past runs; otherwise what has to end first.
  const when = heat.resumeAt !== null && heat.resumeAt > nowMs
    ? tr('heat.when.at', { time: whenLabel(heat.resumeAt, nowMs, (_, v) => String(v?.time ?? ''), locale) })
    : job ? tr('heat.when.after', { name: job }) : tr('heat.when.unknown');
  return { why, when };
}
