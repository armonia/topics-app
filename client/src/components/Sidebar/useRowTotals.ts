/** The column's side of `rowTotals`: one reading of who works, for every row that sums others. */
import { createContext, useCallback, useMemo } from 'react';
import { Bot, Globe } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { attentionOf, type AttentionRows } from '../../state/attention';
import { useSignalsStore } from '../../state/signals';
import { useBoardTasks } from '../../lib/boardTasksStore';
import { awaitsCard, standsWaiting, useChatsAskingOwner, useParkedChats } from '../../state/chatStandsWaiting';
import { useCloseStates } from '../../state/closeStates';
import { terminalSubject, topicSubject } from '../../../../shared/attention';
import { agentsAtWorkUnder, type ChildAgentRow } from '../../../../shared/live-work';
import type { useT } from '../../hooks/useT';
import type { SidebarItem } from '../../lib/buildSidebarItems';
import type { QuestionsByChat } from '../../state/chatQuestions';
import type { RowSegment } from './RowCounts';
import { rowTotals, wantsOf, type RowFacts, type RowTotals } from './rowTotals';

export type TotalsOf = (items: readonly SidebarItem[]) => RowTotals;
/** For a pinned tile, which says the number of the row it stands for. */
export const RowTotalsContext = createContext<TotalsOf | null>(null);

export function useRowTotals({ attention, questions, unlisted, children, cards, pages }: {
  attention: AttentionRows;
  questions: QuestionsByChat;
  unlisted: ReadonlyMap<string, readonly { id: string; name: string }[]>;
  children: ReadonlyMap<string, ChildAgentRow>;
  cards: { get: (topicId: string) => ReturnType<RowFacts['cardsOf']> };
  pages: { get: (topicId: string) => ReturnType<RowFacts['pagesOf']> };
}): TotalsOf {
  const { live, hydrated } = useSignalsStore(useShallow((s) => ({ live: s.liveStreamTopics, hydrated: s.hydratedStreamTopics })));
  const verdicts = useCloseStates();
  const askOwner = useChatsAskingOwner();
  const parked = useParkedChats();
  const board = useBoardTasks();
  const facts = useMemo((): RowFacts => {
    const agents = [...children.values()];
    const isWaiting: RowFacts['isWaiting'] = (item) => {
      const id = item.topic?.id ?? item.terminal?.id;
      if (!id || item.archived) return false;
      const own = attention.get(item.topic ? topicSubject(id) : terminalSubject(id));
      return standsWaiting({
        turnOpen: live.has(id) || hydrated.has(id) || children.get(id)?.state === 'working', inProgress: own?.state === 'working', tasks: own?.background ?? [],
        agents: item.topic ? agentsAtWorkUnder(agents, id) : 0, state: item.topic && verdicts[id], sent: awaitsCard(board, id, item.topic && verdicts[id]), asksOwner: askOwner.has(id),
      });
    };
    const facts: RowFacts = {
    isWaiting,
    // What the row's own sign says: a lit question or failure comes before the work (`rowState`).
    isWorking: (item) => {
      if (item.type === 'channel') return item.channel?.state === 'working' && !item.channel.down;
      const subject = item.topic ? topicSubject(item.topic.id) : item.terminal && item.terminal.type !== 'shell' ? terminalSubject(item.terminal.id) : null;
      if (!subject || (item.topic && parked.has(item.topic.id))) return false;
      const view = attentionOf(attention, subject);
      if (view.lit && (view.tier === 'needs-you' || view.tier === 'error')) return false;
      // A closed turn that only waits (an agent, a card, an hour) is not work: its row says so, and so does the sum.
      if (attention.get(subject)?.state === 'working' && !isWaiting(item)) return true;
      return !!item.topic && (live.has(item.topic.id) || hydrated.has(item.topic.id) || children.get(item.topic.id)?.state === 'working');
    },
    wantsOf: (item) => {
      const wants = wantsOf(item, attention, questions, askOwner);
      // Nothing of it goes on: it is stopped on the person, with the bell.
      return wants === 'asks' && !facts.isWorking(item) && !isWaiting(item) ? 'stopped' : wants;
    },
    unlistedUnder: (id) => unlisted.get(id),
    cardsOf: (id) => cards.get(id),
    pagesOf: (id) => pages.get(id),
    };
    return facts;
  }, [verdicts, askOwner, parked, board, attention, questions, unlisted, children, cards, pages, live, hydrated]);
  return useCallback((items) => rowTotals(items, facts), [facts]);
}

/** The pills a parent shares with its rows. */
export function totalSegments(tr: ReturnType<typeof useT>, totals: RowTotals, kind: 'project' | 'folder', cards: RowSegment | null, press: { onPress: () => void; expanded: boolean }): RowSegment[] {
  const out: RowSegment[] = [
    { id: 'subagents', icon: Bot, n: totals.agents, label: totals.agents === 1 ? tr('sidebar.subagents.one') : tr('sidebar.subagents.many', { n: totals.agents }), testId: `${kind}-subagents`, ...press },
  ];
  if (cards) out.push(cards);
  out.push({ id: 'pages', icon: Globe, pageIds: totals.pageIds, n: totals.pages, label: totals.pages === 1 ? tr('sidebar.pages.one') : tr('sidebar.pages.many', { n: totals.pages }), testId: `${kind}-pages`, ...press });
  return out.filter((s) => s.n > 0);
}
