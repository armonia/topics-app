/**
 * WHAT THE AGENTS NEED OF YOU, read from the bell's own ledger: the questions
 * of the chats, one each, in the bell's order. «Now» lists them first and the
 * number of the Agents tile counts them. The cards are the Board's, which has a
 * number of its own: counted here too, the same ones would be in two totals.
 * Pure: no React, no words.
 */
import type { BellEntry, BellLayout } from './bellGroups';
import type { JobSchedule } from './scheduledJobs';

export interface Ask {
  key: string;
  /** The question; the title alone when what waits has no words (a permission, a plan). */
  question: string;
  /** The chat that asks, when the question is not already its title. */
  from: string | null;
  opens: { kind: 'subject'; subject: string; title: string } | { kind: 'item'; item: Extract<BellEntry, { source: 'topics' }>['item'] };
}

const ASKING_ROWS = new Set(['question', 'chat']);

/** Null for what is not a question of a chat: a card, an automation, the rest of the bell. */
function askOf(entry: BellEntry): Ask | null {
  switch (entry.source) {
    case 'topics': {
      const { item } = entry;
      // A job has its row among the automations.
      if (item.kind === 'job' || item.kind === 'card' || item.tier !== 'needs-you') return null;
      return { key: entry.key, question: item.detail ?? item.title, from: item.detail ? item.title : item.project, opens: { kind: 'item', item } };
    }
    case 'open-question':
      return entry.card ? null : {
        key: entry.key, question: entry.question.question, from: entry.chatName,
        opens: { kind: 'subject', subject: `topic:${entry.question.topicId}`, title: entry.chatName },
      };
    case 'needs-you': {
      const { row } = entry;
      if (row.taskId || !ASKING_ROWS.has(row.reason)) return null;
      return { key: entry.key, question: row.title, from: null, opens: { kind: 'subject', subject: row.key, title: row.title } };
    }
    default:
      return null;
  }
}

const countedEntries = (layout: BellLayout): BellEntry[] => [...layout.top, ...layout.groups.flatMap((group) => group.entries)];

export function asksOf(layout: BellLayout): Ask[] {
  return countedEntries(layout).flatMap((entry) => askOf(entry) ?? []);
}

/** The automations of Topics on the bell, by id: when they change, the list of the jobs is worth reading again. */
export function jobsOnBell(layout: BellLayout): string[] {
  // The bell counts only the ones stopped on an ok; the others are in it all the same, under «Other».
  return [...countedEntries(layout), ...layout.other.flatMap((group) => group.entries)].flatMap((entry) => (entry.source === 'topics' && entry.item.kind === 'job' ? entry.item.id : []));
}

const DAY = 86_400_000;

/** Its one date falls within a day: after that the yes is worth nothing any more. */
export function isDueSoon(schedule: JobSchedule, now: number): boolean {
  const at = schedule.kind === 'at' ? Date.parse(schedule.at) : NaN;
  return at >= now && at < now + DAY;
}
