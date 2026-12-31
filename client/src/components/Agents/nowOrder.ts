/** The order of «Needs you»: which automations to switch on cannot wait, and what stays in the five rows in sight. */
import type { AutomationItem } from '../../lib/automationList';
import { IN_SIGHT } from './nowSight';

const DAY = 86_400_000;

/** The one date of a job that starts once, or null. */
export function dateOf({ job }: AutomationItem): number | null {
  const at = job?.schedule.kind === 'at' ? Date.parse(job.schedule.at) : NaN;
  return Number.isFinite(at) ? at : null;
}

/** In a day the yes is worth nothing any more: those apart, nearest first. A date gone by says so, last. */
export function switchOnOrder(items: readonly AutomationItem[], now: number): { soon: AutomationItem[]; later: AutomationItem[]; passed: AutomationItem[] } {
  const dated = (item: AutomationItem) => dateOf(item) ?? Number.POSITIVE_INFINITY;
  const byDate = [...items].sort((a, b) => dated(a) - dated(b));
  return {
    passed: byDate.filter((item) => dated(item) < now),
    soon: byDate.filter((item) => dated(item) >= now && dated(item) < now + DAY),
    later: items.filter((item) => dated(item) >= now + DAY),
  };
}

/** The questions first, but never so many that what expires today and the rest to switch on fall under the fold. */
export function inSight<T>(questions: readonly T[], due: readonly T[], group: readonly T[]): T[] {
  const room = IN_SIGHT - Math.min(group.length, 1);
  const dueKept = Math.min(due.length, Math.max(1, room - questions.length));
  const asked = room - dueKept;
  return [...questions.slice(0, asked), ...due.slice(0, dueKept), ...group, ...questions.slice(asked), ...due.slice(dueKept)];
}
