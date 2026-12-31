/**
 * The pages agents are using, and whose they are (LAYOUT-51): the ones driven in
 * a pane of this window and the ones no window shows, which keep the app awake
 * (NATDEL-06). One reading for the row of the chat, its project and folder, its
 * card and the line over its field.
 */
import { useMemo, useSyncExternalStore } from 'react';
import { findByTaskRef } from '../../../shared/task-tool';
import { getBoardTasks } from '../lib/boardTasksStore';
import { openTopicInApp } from '../lib/deepLinkEntry';
import { openTaskInApp } from '../lib/openTaskLink';
import { tryHostname } from '../lib/path-utils';
import { getUnattendedBrowserViews, subscribeUnattendedBrowserViews } from '../lib/shell/nativeBrowserRoster';
import { createPaneId } from './pane/adapters/paneConfig';
import { getBrowserPaneChrome, getDrivenPanes, subscribeDrivenPanes } from './browserPaneChrome';
import { getOffScreenPages, type HeldPage } from './offScreenAgentPages';
import { getTopicPages } from './topicBrowserPages';

export interface UnattendedPage { contextId: string; topicId: string; url: string; site: string; /** A card's tab: no chat window holds it. */ card: boolean; /** What the agent does there, in its own words. */ action?: string }

const NONE: readonly UnattendedPage[] = [];
const named = (p: HeldPage): UnattendedPage => ({ contextId: p.contextId, topicId: p.card ? p.card.agentTopicId ?? '' : p.topicId, url: p.url, site: tryHostname(p.url) || p.url, card: !!p.card });

/** `task-1234abcd-…` belongs to the card whose id starts with those eight. */
const isOfCard = (p: HeldPage, taskId: string) => !!p.card && p.contextId.startsWith(`task-${taskId.slice(0, 8)}-`);

const PANE = 'browser:';
const contextOf = (paneId: string) => (paneId.startsWith(PANE) ? paneId.slice(PANE.length) : paneId);

const useOffScreen = () => useSyncExternalStore(subscribeUnattendedBrowserViews, getUnattendedBrowserViews, getUnattendedBrowserViews);
const useDriven = () => useSyncExternalStore(subscribeDrivenPanes, getDrivenPanes, getDrivenPanes);

/** Those of a chat (its own, or of the card it works for) and of the cards given. */
export function usePagesInUse({ topicId, taskIds }: { topicId?: string; taskIds?: readonly string[] }): readonly UnattendedPage[] {
  const ids = useOffScreen();
  const driven = useDriven();
  const cards = taskIds?.join(' ') ?? '';
  return useMemo(() => {
    if (ids.size === 0 && driven.size === 0) return NONE;
    const of = cards ? cards.split(' ') : [];
    const out = new Map<string, UnattendedPage>();
    for (const p of getOffScreenPages()) {
      if (ids.has(p.contextId) && ((!!topicId && (p.topicId === topicId || p.card?.agentTopicId === topicId)) || of.some((id) => isOfCard(p, id)))) out.set(p.contextId, named(p));
    }
    const own = topicId ? getTopicPages().get(topicId) ?? [] : [];
    for (const [paneId, action] of driven) {
      const contextId = contextOf(paneId);
      const seen = out.get(contextId);
      const page = own.find((t) => t.contextId === contextId);
      const card = of.some((id) => contextId.startsWith(`task-${id.slice(0, 8)}-`));
      if (seen) out.set(contextId, { ...seen, action });
      else if (page || card || contextId === topicId) {
        const url = page?.url || getBrowserPaneChrome(paneId)?.url || '';
        out.set(contextId, { contextId, topicId: topicId ?? '', url, site: tryHostname(url) || url, card, action });
      }
    }
    return out.size === 0 ? NONE : [...out.values()];
  }, [ids, driven, topicId, cards]);
}

/** Is one of these pages in use? Asked by the globe alone: neither the row nor the column is drawn again. */
export function useAnyPageInUse(contextIds: readonly string[]): boolean {
  const ids = useOffScreen();
  const driven = useDriven();
  return contextIds.some((id) => ids.has(id) || driven.has(PANE + id));
}

/** The page comes to the front, wherever it lives: its chat's window, or its card's tab. */
export async function openUnattendedPage({ contextId, topicId, url, card }: UnattendedPage): Promise<void> {
  // The card is named by its page: its own tabs may not be read yet, and asked for by the chat they would not be found.
  const task = card ? findByTaskRef(getBoardTasks(), /^task-([^-]+)-/.exec(contextId)?.[1]) : undefined;
  if (task) { openTaskInApp({ taskId: task.id }, createPaneId('browser', contextId)); return; }
  if (!card) openTopicInApp({ topicId });
  const { focusBrowserContextLive } = await import('../lib/focusBrowserContext');
  await focusBrowserContextLive({ contextId, url, reopen: true, ...(topicId ? { topicId } : {}) });
}
