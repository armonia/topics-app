/**
 * WHAT THE AGENTS NEED OF YOU, read from the bell's own ledger: the questions
 * of the chats and of the cards, one each, in the bell's order. «Now» lists
 * them first and the number of the Agents tile counts them, so neither can say
 * something the bell does not. Pure: no React, no words.
 */
import type { BellEntry, BellLayout } from './bellGroups';

export interface Ask {
  key: string;
  /** The question; the title alone when what waits has no words (a permission, a plan). */
  question: string;
  /** The chat or the card that asks, when the question is not already its title. */
  from: string | null;
  opens: { kind: 'subject'; subject: string; title: string } | { kind: 'card'; id: string } | { kind: 'item'; item: Extract<BellEntry, { source: 'topics' }>['item'] };
}

const ASKING_ROWS = new Set(['question', 'human_ask', 'chat']);

function askOf(entry: BellEntry): Ask | null {
  switch (entry.source) {
    case 'topics': {
      const { item } = entry;
      // A job has its row among the automations; a card in review that asks nothing is not a question.
      if (item.kind === 'job' || item.tier !== 'needs-you' || item.reason === 'review' || item.reason === 'parked') return null;
      return { key: entry.key, question: item.detail ?? item.title, from: item.detail ? item.title : item.project, opens: item.kind === 'card' ? { kind: 'card', id: item.id } : { kind: 'item', item } };
    }
    case 'open-question':
      return {
        key: entry.key, question: entry.question.question, from: entry.chatName,
        opens: entry.card ? { kind: 'card', id: entry.card.id } : { kind: 'subject', subject: `topic:${entry.question.topicId}`, title: entry.chatName },
      };
    case 'card': {
      const { card } = entry;
      const asked = (card.reviewPlace?.section === 'you' && card.reviewPlace.reason.vars.question) || card.humanAsk;
      return asked ? { key: entry.key, question: String(asked), from: card.text, opens: { kind: 'card', id: card.id } } : null;
    }
    case 'needs-you': {
      const { row } = entry;
      if (!ASKING_ROWS.has(row.reason)) return null;
      return { key: entry.key, question: row.title, from: null, opens: row.taskId ? { kind: 'card', id: row.taskId } : { kind: 'subject', subject: row.key, title: row.title } };
    }
    default:
      return null;
  }
}

const countedEntries = (layout: BellLayout): BellEntry[] => [...layout.top, ...layout.groups.flatMap((group) => group.entries)];

export function asksOf(layout: BellLayout): Ask[] {
  return countedEntries(layout).flatMap((entry) => askOf(entry) ?? []);
}

/** The automations of Topics on the bell: to switch on, stopped on an ok, or failed. By id. */
export function jobsOnBell(layout: BellLayout): string[] {
  return countedEntries(layout).flatMap((entry) => (entry.source === 'topics' && entry.item.kind === 'job' ? entry.item.id : []));
}

/** The rows of «Now» that come from the hub (automations, silent sources), and the Topics jobs among them: one automation is counted once. */
export interface HubLook { count: number; jobIds: string[] }

/** The automations that wait or are broken, from what is known without opening the page. `fallback`: the hub's own count, before its list is read. */
export function automationsNeed(jobs: readonly string[], hub: HubLook | null, fallback: number): number {
  if (!hub) return jobs.length + fallback;
  const listed = new Set(hub.jobIds);
  return hub.count + jobs.filter((id) => !listed.has(id)).length;
}
