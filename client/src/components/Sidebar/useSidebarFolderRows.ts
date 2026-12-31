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
import { useQuestionsByChat } from '../../state/chatQuestions';
import { useBoardTasks } from '../../lib/boardTasksStore';
import { boardIdForPath } from '../../lib/board';
import { cardStanding } from '../../lib/boardTabCounts';
import { topicSubject } from '../../../../shared/attention';
import type { Topic, TerminalSessionInfo } from '../../types';
import type { FolderCounts } from './SidebarFolders';
import { cardsBeyond } from './rowTotals';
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

  const questions = useQuestionsByChat();
  const tasks = useBoardTasks();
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
    let waiting = 0;
    let working = 0;
    let ringing = 0;
    for (const [subject, chat] of subjects) {
      const view = attentionOf(attention, subject);
      views.push(view);
      if (chat) chats.push(chat);
      const asks = !!chat && questions.has(chat);
      if (asks || (view.lit && view.tier === 'needs-you')) waiting++;
      else if (view.tier === 'working') working++;
      if (asks || view.lit) ringing++;
    }
    const open = tasks.filter((t) => t.status !== 'done' && boards.has(t.projectId));
    // The rule of the project's own pill and of the Board tile: a folder never says another number.
    const stand = (kind: 'needsYou' | 'working') => open.filter((t) => cardStanding(t) === kind).length;
    const totals = totalsOf(inside);
    const beyond = cardsBeyond(totals.cards, boards);
    return { tier: rollupAttention(views).tier, waiting, working, ringing, chats, cards: open.length + beyond.open, cardsWaiting: stand('needsYou') + beyond.waiting, cardsWorking: stand('working') + beyond.working, lastActivity, totals };
  }, [topics, terminalSessions, attention, questions, tasks, totalsOf]);

  return { ...rows, countsOf };
}
