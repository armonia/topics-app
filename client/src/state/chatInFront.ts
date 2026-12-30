/**
 * IS THE SCREEN IN FRONT A CHAT? (MOBILE-CHROME-17)
 *
 * On a phone a chat has no row of buttons at the bottom, and the number that row
 * carried goes on the button that opens the column: whoever draws either asks
 * here, so the two never disagree. A chat inside a project counts as well, and
 * there the window's focus only names the project.
 *
 * It answers from the first frame. A project says which of its tabs is in front
 * once its window has mounted; until then the layout it saved does, or a reload
 * would draw the row and take it away again.
 */
import { useMemo } from 'react';
import { getProjectPathFromPaneId, isChatPaneId, isProjectPaneId, projectLayoutLocalKey } from './pane/adapters';
import { usePaneStore } from './pane/store';
import { useProjectFocusStore } from './projectFocus';

interface SavedGroups {
  groups?: { id: string; activePaneId?: string | null }[];
  focusedGroupId?: string | null;
}

/** The tab a project had in front when it was last on screen. */
export function savedInnerPane(projectPath: string): string | null {
  try {
    const saved = JSON.parse(localStorage.getItem(projectLayoutLocalKey(projectPath)) ?? '{}') as SavedGroups;
    if (!Array.isArray(saved.groups)) return null;
    const group = saved.groups.find((g) => g.id === saved.focusedGroupId) ?? saved.groups[0];
    return group?.activePaneId ?? null;
  } catch {
    return null;
  }
}

export function useChatInFront(paneId: string | null | undefined): boolean {
  const type = usePaneStore((s) => (paneId ? s.panes[paneId]?.type : undefined));
  const projectPath = paneId && isProjectPaneId(paneId) ? getProjectPathFromPaneId(paneId) : null;
  const inner = useProjectFocusStore((s) => (projectPath ? s.activePaneByProject[projectPath] : undefined));
  const saved = useMemo(() => (projectPath ? savedInnerPane(projectPath) : null), [projectPath]);
  if (!paneId) return false;
  if (projectPath) {
    const front = inner === undefined ? saved : inner;
    return !!front && isChatPaneId(front);
  }
  return type ? type === 'chat' : isChatPaneId(paneId);
}
