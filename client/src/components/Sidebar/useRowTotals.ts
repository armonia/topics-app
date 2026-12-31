/** The column's side of `rowTotals`: one reading of who works, for every row that sums others. */
import { useCallback, useMemo } from 'react';
import { Bot, Globe } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { attentionOf, type AttentionRows } from '../../state/attention';
import { useSignalsStore } from '../../state/signals';
import { terminalSubject, topicSubject } from '../../../../shared/attention';
import type { ChildAgentRow } from '../../../../shared/live-work';
import type { useT } from '../../hooks/useT';
import type { SidebarItem } from '../../lib/buildSidebarItems';
import type { RowSegment } from './RowCounts';
import { rowTotals, type RowFacts, type RowTotals } from './rowTotals';

export type TotalsOf = (items: readonly SidebarItem[]) => RowTotals;

export function useRowTotals({ attention, children, cards, pages }: {
  attention: AttentionRows;
  children: ReadonlyMap<string, ChildAgentRow>;
  cards: { get: (topicId: string) => ReturnType<RowFacts['cardsOf']> };
  pages: { get: (topicId: string) => ReturnType<RowFacts['pagesOf']> };
}): TotalsOf {
  const { live, hydrated } = useSignalsStore(useShallow((s) => ({ live: s.liveStreamTopics, hydrated: s.hydratedStreamTopics })));
  const facts = useMemo((): RowFacts => ({
    // What the row's own sign says: a lit question or failure comes before the work (`rowState`).
    isWorking: (item) => {
      if (item.type === 'channel') return item.channel?.state === 'working' && !item.channel.down;
      const subject = item.topic ? topicSubject(item.topic.id) : item.terminal && item.terminal.type !== 'shell' ? terminalSubject(item.terminal.id) : null;
      if (!subject) return false;
      const view = attentionOf(attention, subject);
      if (view.lit && (view.tier === 'needs-you' || view.tier === 'error')) return false;
      if (attention.get(subject)?.state === 'working') return true;
      return !!item.topic && (live.has(item.topic.id) || hydrated.has(item.topic.id) || children.get(item.topic.id)?.state === 'working');
    },
    cardsOf: (id) => cards.get(id),
    pagesOf: (id) => pages.get(id),
  }), [attention, children, cards, pages, live, hydrated]);
  return useCallback((items) => rowTotals(items, facts), [facts]);
}

/** The pills a parent shares with its rows. */
export function totalSegments(tr: ReturnType<typeof useT>, totals: RowTotals, kind: 'project' | 'folder', cards: RowSegment | null, press: { onPress: () => void; expanded: boolean }): RowSegment[] {
  const out: RowSegment[] = [
    { id: 'subagents', icon: Bot, n: totals.agents, label: totals.agents === 1 ? tr('sidebar.subagents.one') : tr('sidebar.subagents.many', { n: totals.agents }), testId: `${kind}-subagents`, ...press },
  ];
  if (cards) out.push(cards);
  out.push({ id: 'pages', icon: Globe, n: totals.pages, label: totals.pages === 1 ? tr('sidebar.pages.one') : tr('sidebar.pages.many', { n: totals.pages }), testId: `${kind}-pages`, ...press });
  return out.filter((s) => s.n > 0);
}
