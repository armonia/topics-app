/**
 * Feeds the window's back and forward (`state/navTrail`): the tab in front, a
 * project's own included, and which tabs are open HERE. A tab closed, or taken
 * to another window, is not.
 */
import { useEffect, useMemo } from 'react';
import type { Topic } from '../types';
import type { Place } from '../lib/navTrail';
import { noteRename, noteVisit, provideNavApp, type PlaceLabel } from '../state/navTrail';
import { useProjectFocusStore } from '../state/projectFocus';
import { usePaneStore } from '../state/pane/store';
import { resolvePaneSpace } from '../state/pane/reducers/spaces';
import { spaceWindowsNow } from '../state/windowPresence';
import { spaceWindowId } from '../lib/windowRole';
import { isWindowSpace } from '../lib/windowTabs';
import { enqueueProjectPaneFocus, getPaneConfig, getProjectPathFromPaneId, isProjectPaneId } from '../state/pane/adapters';
import { browserTabLabel, NEW_TAB_LABEL } from '../lib/browserTabLabel';
import { findProjectPane } from '../lib/projectPanes';
import { getProjectLabel } from '../lib/projectLabel';
import { basename } from '../lib/path-utils';
import { useT } from './useT';
import { useProjectNames } from '../lib/boardProjectsStore';

interface NavTrailArgs {
  focusedPanelId: string | null;
  openPanels: readonly string[];
  projectOpenPanes: Record<string, string[]>;
  topics: Record<string, Topic>;
  terminalSessions: readonly { id: string; name: string }[];
  focusPanel: (id: string) => void;
}

const innerOf = (paneId: string): string | undefined => {
  const path = getProjectPathFromPaneId(paneId);
  return (path && useProjectFocusStore.getState().activePaneByProject[path]) || undefined;
};

export function useNavTrail({ focusedPanelId, openPanels, projectOpenPanes, topics, terminalSessions, focusPanel }: NavTrailArgs): void {
  const tr = useT();

  // Without subscribing the app to it: a change of tab inside a project must
  // not draw the whole window again.
  useEffect(() => {
    if (!focusedPanelId) return;
    const note = () => {
      const inner = isProjectPaneId(focusedPanelId) ? innerOf(focusedPanelId) : undefined;
      noteVisit(inner ? { paneId: focusedPanelId, inner } : { paneId: focusedPanelId });
    };
    note();
    return isProjectPaneId(focusedPanelId) ? useProjectFocusStore.subscribe(note) : undefined;
  }, [focusedPanelId]);

  useEffect(() => {
    const onRename = (e: Event) => {
      const { from, to } = (e as CustomEvent<{ from: string; to: string }>).detail;
      noteRename(from, to);
    };
    window.addEventListener('topics:pane-id-remap', onRename);
    return () => window.removeEventListener('topics:pane-id-remap', onRename);
  }, []);

  const spaces = usePaneStore((s) => s.spaces);
  const namesVersion = useProjectNames();
  const app = useMemo(() => {
    void namesVersion; // labels below read the project names
    const open = new Set(openPanels);
    const isOpen = ({ paneId, inner }: Place): boolean => {
      if (!open.has(paneId)) return false;
      const space = resolvePaneSpace(usePaneStore.getState().panes[paneId], spaces);
      const own = spaceWindowId();
      // Each tab is in one window: the one of its group, when that group has one.
      if (own ? space !== own : isWindowSpace(space) || spaceWindowsNow().has(space)) return false;
      if (!inner) return true;
      // A project whose window is not mounted says nothing: its tab is asked for there.
      const tabs = projectOpenPanes[getProjectPathFromPaneId(paneId) ?? ''];
      return !tabs || tabs.includes(inner);
    };
    const show = ({ paneId, inner }: Place): void => {
      focusPanel(paneId);
      const projectPath = getProjectPathFromPaneId(paneId);
      if (!inner || !projectPath) return;
      const ask = new CustomEvent('topics:focus-project-pane', { detail: { projectPath, paneId: inner }, cancelable: true });
      window.dispatchEvent(ask);
      if (!ask.defaultPrevented) enqueueProjectPaneFocus(projectPath, inner);
    };
    const describe = ({ paneId, inner }: Place): PlaceLabel => {
      const id = inner ?? paneId;
      const projectPath = getProjectPathFromPaneId(paneId);
      const topic = topics[id.startsWith('chat:') ? id.slice('chat:'.length) : id];
      if (topic) return { type: 'chat', name: topic.name };
      if (id.startsWith('draft:') || id.startsWith('chat:')) return { type: 'chat', name: tr('nav.newChat') };
      const pane = inner && projectPath ? findProjectPane(inner, [projectPath]) : usePaneStore.getState().panes[id];
      const inProject = (name: string) => (projectPath ? tr('nav.ofProject', { name, project: getProjectLabel(projectPath) }) : name);
      if (!inner && projectPath) return { type: 'project', name: getProjectLabel(projectPath) };
      if (!pane) return { type: 'chat', name: id };
      if (pane.type === 'browser') {
        const name = browserTabLabel(pane);
        return { type: 'browser', name: name === NEW_TAB_LABEL ? tr('newTab.title') : name };
      }
      if (pane.type === 'terminal') {
        const session = terminalSessions.find((s) => id === `terminal:${s.id}`);
        return { type: 'terminal', name: session?.name || pane.title || getPaneConfig('terminal').label };
      }
      if (pane.type === 'file') return { type: 'file', name: pane.title || basename(pane.filePath ?? '') };
      return { type: pane.type, name: inProject(getPaneConfig(pane.type).label) };
    };
    return { isOpen, show, describe };
  }, [openPanels, projectOpenPanes, spaces, topics, terminalSessions, focusPanel, tr, namesVersion]);
  useEffect(() => { provideNavApp(app); }, [app]);
}
