/**
 * The pages agents are using with no window showing them, and whose they are
 * (NATDEL-06): they keep the app awake, so the row of that chat, its card and the
 * panel over its field all say so.
 */
import { useMemo, useSyncExternalStore } from 'react';
import { findByTaskRef } from '../../../shared/task-tool';
import { getBoardTasks } from '../lib/boardTasksStore';
import { openTopicInApp } from '../lib/deepLinkEntry';
import { openTaskInApp } from '../lib/openTaskLink';
import { tryHostname } from '../lib/path-utils';
import { getUnattendedBrowserViews, subscribeUnattendedBrowserViews } from '../lib/shell/nativeBrowserRoster';
import { createPaneId } from './pane/adapters/paneConfig';
import { getOffScreenPages, type HeldPage } from './offScreenAgentPages';

export interface UnattendedPage { contextId: string; topicId: string; url: string; site: string; /** A card's tab: no chat window holds it. */ card: boolean }

const NONE: readonly UnattendedPage[] = [];
const named = (p: HeldPage): UnattendedPage => ({ contextId: p.contextId, topicId: p.card ? p.card.agentTopicId ?? '' : p.topicId, url: p.url, site: tryHostname(p.url) || p.url, card: !!p.card });

/** `task-1234abcd-…` belongs to the card whose id starts with those eight. */
const isOfCard = (p: HeldPage, taskId: string) => !!p.card && p.contextId.startsWith(`task-${taskId.slice(0, 8)}-`);

/** Those of a chat (its own, or of the card it works for) and of the cards given. */
export function useUnattendedPages({ topicId, taskIds }: { topicId?: string; taskIds?: readonly string[] }): readonly UnattendedPage[] {
  const ids = useSyncExternalStore(subscribeUnattendedBrowserViews, getUnattendedBrowserViews, getUnattendedBrowserViews);
  const cards = taskIds?.join(' ') ?? '';
  return useMemo(() => {
    if (ids.size === 0) return NONE;
    const of = cards ? cards.split(' ') : [];
    return getOffScreenPages().filter((p) => ids.has(p.contextId)
      && ((!!topicId && (p.topicId === topicId || p.card?.agentTopicId === topicId)) || of.some((id) => isOfCard(p, id)))).map(named);
  }, [ids, topicId, cards]);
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
