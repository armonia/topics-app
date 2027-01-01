/**
 * The column's side of `lib/sidebarFolderRows.ts`: feeds it the folders, makes
 * the row of a filed thing that has none, and counts what a folder says.
 */
import { useCallback, useMemo } from 'react';
import { buildFolderRows, type FolderRows } from '../../lib/sidebarFolderRows';
import { emptyProject } from '../../lib/sidebarProjectFamilies';
import { useSidebarFolders } from '../../lib/sidebarFoldersStore';
import type { SidebarItem } from '../../lib/buildSidebarItems';
import { projectChildSubjects } from '../../state/attentionRollups';
import { attentionOf, rollupAttention, type AttentionRows, type SubjectAttention } from '../../state/attention';
import { useBoardTasks } from '../../lib/boardTasksStore';
import { boardIdForPath } from '../../lib/board';
import { cardsStanding } from '../../lib/boardTabCounts';
import { topicSubject } from '../../../../shared/attention';
import type { Topic, TerminalSessionInfo } from '../../types';
import type { FolderCounts } from './SidebarFolders';
import { cardsBeyond } from './rowTotals';
import { useShallow } from 'zustand/react/shallow';
import { standsWaiting } from '../../state/chatStandsWaiting';
import { useSignalsStore } from '../../state/signals';
import type { TotalsOf } from './useRowTotals';

export function useSidebarFolderRows(
  items: SidebarItem[],
  { query, topics, terminalSessions, attention, totalsOf }: { query: string; topics: Record<string, Topic>; terminalSessions: readonly TerminalSessionInfo[]; attention: AttentionRows; totalsOf: TotalsOf },
): FolderRows & { countsOf: (inside: SidebarItem[]) => FolderCounts } {
  const tree = useSidebarFolders();
  const rows = useMemo(() => buildFolderRows(items, tree, {
    query,
    missing: (key) => {
      if (key.startsWith('project:')) return emptyProject(key.slice('project:'.length), false);
      const topic = topics[key];
      if (!topic || topic.archived || topic.projectPath) return null;
      return { id: topic.id, type: 'chat', name: topic.name, icon: topic.icon ?? '', lastActivity: 0, notificationCount: 0, archived: false, topic };
    },
  }), [items, tree, query, topics]);

  const tasks = useBoardTasks();
  const { live, hydrated } = useSignalsStore(useShallow((s) => ({ live: s.liveStreamTopics, hydrated: s.hydratedStreamTopics })));
  const countsOf = useCallback((inside: SidebarItem[]): FolderCounts => {
    const subjects = new Map<string, string | null>(); // subject, and the chat it is when it is one
    const boards = new Set<string>();
    let lastActivity = 0;
    const walk = (list: readonly SidebarItem[]) => {
      for (const item of list) {
        lastActivity = Math.max(lastActivity, Number(item.lastActivity) || 0);
        if (item.type === 'chat') {
          subjects.set(topicSubject(item.id), item.id);
          walk(item.subAgents ?? []);
        }
        if (item.type !== 'project' || !item.projectPath) continue;
        boards.add(boardIdForPath(item.projectPath));
        for (const child of projectChildSubjects(item.projectPath, topics, terminalSessions)) subjects.set(child.subject, child.kind === 'chat' ? child.id : null);
        walk((item.children ?? []).filter((c) => c.type === 'project'));
      }
    };
    walk(inside);
    const views: SubjectAttention[] = [];
    const chats: string[] = [];
    let working = 0;
    let waits = 0;
    for (const [subject, chat] of subjects) {
      const view = attentionOf(attention, subject);
      views.push(view);
      if (chat) chats.push(chat);
      if (view.tier !== 'working') continue;
      // A closed turn that only waits is not work (LAYOUT-51), drawn or not: the project that holds it says so too.
      if (chat && standsWaiting({ turnOpen: live.has(chat) || hydrated.has(chat), inProgress: true, tasks: view.background, agents: 0, state: undefined, sent: false })) waits++;
      else working++;
    }
    const open = tasks.filter((t) => t.status !== 'done' && boards.has(t.projectId));
    // The rule of the project's own pill and of the Board tile: a folder never says another number.
    const own = cardsStanding(open);
    const totals = totalsOf(inside);
    const beyond = cardsBeyond(totals.cards, boards);
    return { tier: rollupAttention(views).tier, working, waits, chats, cards: open.length + beyond.open, cardsWaiting: own.waiting + beyond.waiting, cardsWorking: own.working + beyond.working, lastActivity, totals };
  }, [topics, terminalSessions, attention, tasks, totalsOf, live, hydrated]);

  return { ...rows, countsOf };
}
