/**
 * The app shell's side of `agentPageFiling`: what a layout already holds, and
 * the frames about pages of chats that may not be on screen (TOPIC-BROWSER-06).
 */
import { useCallback, useEffect, useRef, type MutableRefObject } from 'react';
import { usePaneStore } from '../../state/pane/store';
import { createPaneId, getBrowserOrigin } from '../../state/pane/adapters';
import { projectPanesLocalKey } from '../../state/pane/adapters/projectLayoutSync';
import { isProjectBrowserPaneOpen } from '../../state/pane/adapters/projectBrowserPanes';
import { resolveTerminalBrowserContext } from '../../state/browserSpawner';
import { onServerHydrated } from '../../state/pane/middleware/serverHydrated';
import { releaseOffScreenPages } from '../../state/offScreenAgentPages';
import { isTauri } from '../../lib/shell';
import { isMainWindow } from '../../lib/windowRole';
import { isTopicShownInAnotherWindow } from '../../state/windowPresence';
import type { WSMessage } from '../../types';
import {
  claimAgentPage, closeAgentSheet, installUnmountedChatFiler, reuniteDoubledPages, type AgentPageDeps,
} from './agentPageFiling';

const REUNITE_RETRY_MS = 3_000;

/** Is this pane in the saved layout of a project window, mounted or not? */
function isSavedProjectPane(projectPath: string, paneId: string): boolean {
  try {
    const saved = JSON.parse(localStorage.getItem(projectPanesLocalKey(projectPath)) ?? '{}') as {
      nonChatPanes?: { id?: string }[];
    };
    return !!saved.nonChatPanes?.some((p) => p?.id === paneId);
  } catch {
    return false;
  }
}

export function useAgentPageFiling(args: {
  isMobile: boolean;
  topics: AgentPageDeps['topics'];
  openPanelsRef: MutableRefObject<string[]>;
  focusedPanelIdRef: MutableRefObject<string | null>;
  owningRenderedProject: (paneId: string) => string | null;
  onWSMessage: (handler: (msg: WSMessage) => void) => () => void;
}): () => AgentPageDeps {
  const { isMobile, topics, openPanelsRef, focusedPanelIdRef, owningRenderedProject, onWSMessage } = args;
  const topicsRef = useRef(topics);
  useEffect(() => { topicsRef.current = topics; }, [topics]);

  const deps = useCallback((): AgentPageDeps => ({
    isMobile,
    topics: topicsRef.current,
    holdsNativeView: (topicId) => isTauri && isMainWindow() && !isTopicShownInAnotherWindow(topicId),
    layoutHolds: (contextId) => {
      const paneId = createPaneId('browser', contextId);
      const projectPath = getBrowserOrigin(contextId)?.projectPath ?? topicsRef.current[contextId]?.projectPath;
      return openPanelsRef.current.includes(paneId)
        || !!usePaneStore.getState().panes[paneId]
        || owningRenderedProject(paneId) !== null
        || isProjectBrowserPaneOpen(contextId)
        || (!!projectPath && isSavedProjectPane(projectPath, paneId));
    },
  }), [isMobile, openPanelsRef, owningRenderedProject]);

  useEffect(() => installUnmountedChatFiler(deps), [deps]);

  useEffect(() => onWSMessage((msg) => {
    // An agent-owned chat: its page is filed in a chat window, never tiled.
    if (msg.type === 'browser:file-sheet') claimAgentPage(msg, deps());
    if (msg.type === 'browser:close-pane') releaseOffScreenPages((p) => p.contextId === msg.contextId);
    // Only the agent's close: an archive deletes the window record itself.
    if (msg.type === 'browser:close-pane' && msg.closeSheet) {
      void closeAgentSheet(resolveTerminalBrowserContext(msg.contextId), msg.hostTopicId);
    }
  }), [onWSMessage, deps]);

  const reunited = useRef(new Set<string>());
  const paneIdsAtLoad = useRef<string[] | null>(null);
  useEffect(() => {
    if (isMobile) return;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const run = async (): Promise<void> => {
      const panes = usePaneStore.getState().panes;
      const waiting = await reuniteDoubledPages(
        (paneIdsAtLoad.current ?? []).filter((id) => panes[id]),
        { topics, focusedPaneId: focusedPanelIdRef.current, holdsNativeView: deps().holdsNativeView },
        reunited.current,
      );
      // A pane on screen waits. What hides it (a tab, a cell, a project) lives
      // in more than one store, so it is looked at again instead of listened to.
      if (waiting && !stopped) retry = setTimeout(() => { void run(); }, REUNITE_RETRY_MS);
    };
    const stopWaiting = onServerHydrated(() => {
      paneIdsAtLoad.current ??= Object.keys(usePaneStore.getState().panes);
      void run();
    });
    return () => { stopped = true; clearTimeout(retry); stopWaiting(); };
  }, [isMobile, topics, focusedPanelIdRef, deps]);

  return deps;
}
