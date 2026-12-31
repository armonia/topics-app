/**
 * WHAT A ROW HOLDS, summed: the rows at work under it, those with something for
 * the person, its sub-agents, its open cards and its pages, at any depth, each
 * thing once (LAYOUT-47).
 *
 * Read off the rows the column already draws, never off the whole list of chats:
 * a project's row that walked every chat at each change blocked the page.
 */
import { NEW_TAB_LABEL } from '../../lib/browserTabLabel';
import type { BoardTask } from '../../lib/board';
import type { SidebarItem } from '../../lib/buildSidebarItems';
import type { RowState } from '../../lib/rowState';
import type { AttentionTier } from '../../types';
import { attentionOf, type AttentionRows } from '../../state/attention';
import type { QuestionsByChat } from '../../state/chatQuestions';
import { terminalSubject, topicSubject } from '../../../../shared/attention';
import { cardsStanding } from '../../lib/boardTabCounts';

/** What a row has for the person: it is stopped on them, it asks while it goes on, its last turn failed, it finished unread. */
export type Wants = 'stopped' | 'asks' | 'failed' | 'unread';
export interface WantingRow { id: string; name: string; wants: Wants }

export interface RowTotals {
  /** Rows that work, the summed items themselves included. */
  working: number;
  /** Rows that wait for something that is not the person. */
  waiting: number;
  /** Rows with something for the person, the summed items themselves included. */
  wanting: readonly WantingRow[];
  /** Rows nested under a chat, or under another of them. */
  agents: number;
  /** The open cards of the chats inside. */
  cards: readonly BoardTask[];
  /** The pages in the windows of the chats inside, and the page rows themselves. */
  pages: number;
  /** Which ones, as the browser knows them: the globe of a parent turns while an agent drives one. */
  pageIds: readonly string[];
}

export interface RowFacts {
  isWorking: (item: SidebarItem) => boolean;
  isWaiting: (item: SidebarItem) => boolean;
  /** Null on a row with nothing and on an archived one. A muted chat keeps its mark, so it counts (MUTE-01). */
  wantsOf: (item: SidebarItem) => Wants | null;
  /** The chats that ask and have no row of their own: this row speaks for them. */
  unlistedUnder: (id: string) => readonly { id: string; name: string }[] | undefined;
  cardsOf: (topicId: string) => readonly BoardTask[] | undefined;
  pagesOf: (topicId: string) => readonly { contextId: string }[] | undefined;
}

/** Lit by the rule of the row itself (`notificationCount`): an archived chat carries none. */
export function wantsOf(item: SidebarItem, attention: AttentionRows, questions: QuestionsByChat, askOwner?: ReadonlySet<string>): Wants | null {
  if (item.archived) return null;
  if (item.channel?.down) return 'failed';
  const subject = item.topic ? topicSubject(item.topic.id) : item.terminal ? terminalSubject(item.terminal.id) : null;
  const tier = subject && item.notificationCount > 0 ? attentionOf(attention, subject).tier : null;
  if (tier === 'needs-you') return 'stopped';
  if (item.topic && (questions.has(item.topic.id) || askOwner?.has(item.topic.id))) return 'asks';
  if (tier === 'error') return 'failed';
  return item.notificationCount > 0 ? 'unread' : null;
}

/** The chats that ask and have no row, each under the nearest row above it: its mother, its project, the one that is merged into. */
export function unlistedAsking(rows: readonly SidebarItem[], questions: QuestionsByChat, climb: (id: string) => readonly string[], nameOf: (id: string) => string): Map<string, { id: string; name: string }[]> {
  const out = new Map<string, { id: string; name: string }[]>();
  if (questions.size === 0) return out;
  const listed = new Set<string>();
  const walk = (items: readonly SidebarItem[] | undefined) => { for (const i of items ?? []) { listed.add(i.id); walk(i.subAgents); walk(i.children); } };
  walk(rows);
  for (const id of questions.keys()) {
    if (listed.has(id)) continue;
    const above: string[] = [];
    for (const next of climb(id)) above.push(next);
    for (let i = 0; i < above.length && above.length < 32; i++) for (const next of climb(above[i]!)) if (!above.includes(next)) above.push(next);
    // A project drawn for being filed in a folder may have no row in the list.
    const home = above.find((a) => listed.has(a)) ?? above.find((a) => a.startsWith('project:'));
    if (home) out.set(home, [...(out.get(home) ?? []), { id, name: nameOf(id) }]);
  }
  return out;
}

export function rowTotals(items: readonly SidebarItem[], facts: RowFacts): RowTotals {
  const seen = new Set<string>();
  const wanting: WantingRow[] = [];
  const cards = new Map<string, BoardTask>();
  const pages = new Set<string>();
  let working = 0;
  let waiting = 0;
  let agents = 0;
  const walk = (list: readonly SidebarItem[] | undefined, nested: boolean) => {
    for (const item of list ?? []) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      if (nested) agents++;
      if (item.type !== 'project') {
        if (facts.isWorking(item)) working++;
        else if (facts.isWaiting(item)) waiting++;
        const wants = facts.wantsOf(item);
        if (wants) wanting.push({ id: item.id, name: item.name, wants });
      }
      if (item.type === 'chat') {
        for (const card of facts.cardsOf(item.id) ?? []) cards.set(card.id, card);
        for (const page of facts.pagesOf(item.id) ?? []) pages.add(page.contextId);
      }
      // An empty new tab is not a page yet.
      if (item.type === 'browser' && item.name !== NEW_TAB_LABEL) pages.add(item.id);
      walk(item.subAgents, true);
      walk(item.children, false);
      for (const chat of facts.unlistedUnder(item.id) ?? []) {
        if (seen.has(chat.id)) continue;
        seen.add(chat.id);
        wanting.push({ ...chat, wants: 'asks' });
      }
    }
  };
  walk(items, false);
  return { working, waiting, wanting, agents, cards: [...cards.values()], pages: pages.size, pageIds: [...pages].map((id) => id.replace(/^browser:/, '')) };
}

/** The colour of a parent's number: the most urgent of its rows, in the order of `rowState`. */
export function wantingState(rows: readonly WantingRow[]): RowState {
  const has = (wants: Wants) => rows.some((r) => r.wants === wants);
  return has('stopped') || has('asks') ? 'needs-you' : has('failed') ? 'error' : has('unread') ? 'unread' : 'still';
}

/** A row inside asks, stopped or going on. */
export const anyAsks = (rows: readonly WantingRow[]): boolean => rows.some((r) => r.wants === 'asks' || r.wants === 'stopped');

/** Every row that asks goes on meanwhile: the sign of a parent is then the question's, not the bell. */
export const allGoing = (rows: readonly WantingRow[]): boolean => rows.some((r) => r.wants === 'asks') && !rows.some((r) => r.wants === 'stopped');

/** The tier of a parent with its rows: a channel that does not answer has no attention state of its own to bring one. */
export const tierWith = (tier: AttentionTier | null, rows: readonly WantingRow[]): AttentionTier | null =>
  (tier !== 'needs-you' && rows.some((r) => r.wants === 'failed') ? 'error' : tier);

/** What that number is made of, and the first names: «2 ask, 2 to read, 1 failed: Prices · Orders». */
export function wantingWords(tr: (key: string, vars?: Record<string, string | number>) => string, rows: readonly WantingRow[], names = 4): string {
  const count = (...wants: Wants[]) => rows.filter((r) => wants.includes(r.wants)).length;
  const say = (n: number, key: string) => (n === 0 ? [] : [n === 1 ? tr(`${key}.one`) : tr(`${key}.many`, { n })]);
  const made = [...say(count('stopped', 'asks'), 'rowState.inside.ask'), ...say(count('unread'), 'rowState.inside.unread'), ...say(count('failed'), 'rowState.inside.failed')].join(', ');
  if (rows.length === 0) return '';
  const rest = rows.length - names;
  return `${made}: ${rows.slice(0, names).map((r) => r.name).join(' · ')}${rest > 0 ? ` · ${tr('attention.project.more', { n: rest })}` : ''}`;
}

/** Cards on boards already counted whole, plus those the chats opened elsewhere: how many, how many wait for the person and how many work. */
export function cardsBeyond(cards: readonly BoardTask[], boards: ReadonlySet<string>): { open: number; waiting: number; working: number } {
  const elsewhere = cards.filter((c) => !boards.has(c.projectId));
  return { open: elsewhere.length, ...cardsStanding(elsewhere) };
}
