/**
 * Is an agent using a page of this window right now? A reload closes every
 * native view, a form filled halfway included, so the window does not reload by
 * itself meanwhile (IDLE-09).
 */
import { findByTaskRef } from '../../../shared/task-tool';
import { getBoardTasks } from '../lib/boardTasksStore';
import type { SelfReloadHold } from '../lib/devBundleReload';
import { getUnattendedBrowserViews, liveBrowserViews, subscribeUnattendedBrowserViews } from '../lib/shell/nativeBrowserRoster';
import { nativeViewHolders } from '../lib/shell/nativeBrowserViews';
import { getOffScreenPages, subscribeOffScreenPages } from './offScreenAgentPages';
import { useSignalsStore } from './signals';
import { getTopicPages } from './topicBrowserPages';

/**
 * A turn that goes on, or stands on a permission. One that is over and waits to be read
 * uses no page: counted, a window out of view kept its old version until somebody came.
 */
function worksNow(topicId: string | null | undefined): boolean {
  if (!topicId) return false;
  const s = useSignalsStore.getState();
  const activity = s.sessionActivity.get(topicId);
  return s.liveStreamTopics.has(topicId) || s.hydratedStreamTopics.has(topicId) || !!activity?.working || activity?.tier === 'input';
}

/** A page in a pane: between two commands nothing says it is driven, the open turn of its chat does. */
function worksInPane(contextId: string): boolean {
  if (useSignalsStore.getState().browserBusyPaneIds.has(`browser:${contextId}`)) return true;
  const card = /^task-([^-]+)-/.exec(contextId)?.[1];
  if (worksNow(contextId) || (card && worksNow(findByTaskRef(getBoardTasks(), card)?.assignedTopicId))) return true;
  for (const [topicId, tabs] of getTopicPages()) {
    if (tabs.some((t) => t.contextId === contextId) && worksNow(topicId)) return true;
  }
  return false;
}

export function isAgentPageInUse(): boolean {
  // Off screen a page stays only while it is used, or while it holds typed text.
  if (getUnattendedBrowserViews().size > 0) return true;
  // Asked for, and its view not there yet.
  if (getOffScreenPages().some((p) => nativeViewHolders(p.contextId) <= 1)) return true;
  return [...liveBrowserViews()].some(worksInPane);
}

export const AGENT_PAGES_HOLD: SelfReloadHold = {
  isHeld: isAgentPageInUse,
  subscribe(onChange) {
    const stops = [subscribeUnattendedBrowserViews(onChange), subscribeOffScreenPages(onChange), useSignalsStore.subscribe(onChange)];
    return () => { for (const stop of stops) stop(); };
  },
};
