/**
 * WHAT A ROW HOLDS, summed: the rows at work under it, its sub-agents, its open
 * cards and its pages, at any depth, each thing once (LAYOUT-47).
 *
 * It walks the rows of the column, a hundred at most, and never the topics,
 * which are thousands: who works and which cards are whose is already known when
 * it is asked.
 */
import type { BoardTask } from '@/lib/board';
import { NEW_TAB_LABEL } from '@/lib/browserTabLabel';
import type { SidebarItem } from '@/lib/buildSidebarItems';
import { taskCardPhase } from '@/lib/taskCardState';

export interface RowTotals {
  /** Chats, terminals and channels whose row says «at work». */
  working: number;
  /** The chats and terminals nested under another one. */
  agents: number;
  /** The open cards the chats inside opened, each once. */
  cards: readonly BoardTask[];
  /** The pages in the windows of the chats inside, and the page rows themselves. */
  pages: number;
}

export interface RowFacts {
  isWorking: (item: SidebarItem) => boolean;
  cardsOf: (topicId: string) => readonly BoardTask[] | undefined;
  pagesOf: (topicId: string) => readonly { contextId: string }[] | undefined;
}

export function rowTotals(items: readonly SidebarItem[], facts: RowFacts): RowTotals {
  const seen = new Set<string>();
  const cards = new Map<string, BoardTask>();
  const pages = new Set<string>();
  let working = 0;
  let agents = 0;
  const walk = (list: readonly SidebarItem[] | undefined, nested: boolean) => {
    for (const item of list ?? []) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      if (nested) agents++;
      if (item.type !== 'project' && facts.isWorking(item)) working++;
      if (item.type === 'chat') {
        for (const card of facts.cardsOf(item.id) ?? []) cards.set(card.id, card);
        for (const page of facts.pagesOf(item.id) ?? []) pages.add(page.contextId);
      }
      // An empty new tab is not a page yet.
      if (item.type === 'browser' && item.name !== NEW_TAB_LABEL) pages.add(item.id);
      walk(item.subAgents, true);
      walk(item.children, false);
    }
  };
  walk(items, false);
  return { working, agents, cards: [...cards.values()], pages: pages.size };
}

/** Cards on boards already counted whole, plus those the chats opened elsewhere: how many, how many wait for the person and how many work. */
export function cardsBeyond(cards: readonly BoardTask[], boards: ReadonlySet<string>): { open: number; waiting: number; working: number } {
  const elsewhere = cards.filter((c) => !boards.has(c.projectId));
  const inPhase = (phase: ReturnType<typeof taskCardPhase>) => elsewhere.filter((c) => taskCardPhase(c) === phase).length;
  return { open: elsewhere.length, waiting: inPhase('review'), working: inPhase('working') };
}
