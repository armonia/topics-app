/**
 * The column's side of `lib/sidebarFolderRows.ts`: feeds it the folders, makes
 * the row of a filed thing that has none, and counts what a shut folder says.
 */
import { useCallback, useMemo } from 'react';
import { buildFolderRows, type FolderRows } from '../../lib/sidebarFolderRows';
import { emptyProject } from '../../lib/sidebarProjectFamilies';
import { useSidebarFolders } from '../../lib/sidebarFoldersStore';
import type { SidebarItem } from '../../lib/buildSidebarItems';
import { projectChildSubjects } from '../../state/attentionRollups';
import { attentionOf, type AttentionRows } from '../../state/attention';
import { topicSubject } from '../../../../shared/attention';
import type { Topic, TerminalSessionInfo } from '../../types';
import type { FolderCounts } from './SidebarFolders';

export function useSidebarFolderRows(
  items: SidebarItem[],
  { query, topics, terminalSessions, attention }: { query: string; topics: Record<string, Topic>; terminalSessions: readonly TerminalSessionInfo[]; attention: AttentionRows },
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

  const countsOf = useCallback((inside: SidebarItem[]): FolderCounts => {
    const subjects = new Set<string>();
    const walk = (list: readonly SidebarItem[]) => {
      for (const item of list) {
        if (item.type === 'chat') subjects.add(topicSubject(item.id));
        if (item.type !== 'project' || !item.projectPath) continue;
        for (const child of projectChildSubjects(item.projectPath, topics, terminalSessions)) subjects.add(child.subject);
        walk((item.children ?? []).filter((c) => c.type === 'project'));
      }
    };
    walk(inside);
    let waiting = 0;
    let working = 0;
    for (const subject of subjects) {
      const { tier } = attentionOf(attention, subject);
      if (tier === 'needs-you') waiting++;
      else if (tier === 'working') working++;
    }
    return { waiting, working };
  }, [topics, terminalSessions, attention]);

  return { ...rows, countsOf };
}
