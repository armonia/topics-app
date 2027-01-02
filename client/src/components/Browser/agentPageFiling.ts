/**
 * An agent's page belongs to its chat even when that chat is not on screen: it
 * goes into the chat's window, minimised, instead of becoming a pane of its own.
 * The chats that are on screen take it through their own door; this is the
 * answer for all the others (TOPIC-BROWSER-06).
 */
import { registerUnmountedChatFiler, openInTopicWindow, topicWindowOnScreen } from '../../lib/topicWindowDoor';
import { resolveBrowserNavigateUrl } from '../../lib/browserNavUrl';
import { loadTopicWindowStore } from './topicBrowserWindowLazy';
import { releaseArrivedSheetFromLayout } from './reclaimFromLayout';
import { holdOffScreenPage, releaseOffScreenPages } from '../../state/offScreenAgentPages';
import { isPaneOnScreen } from '../../lib/paneOnScreen';
import { findTopicOfPage, getTopicPages } from '../../state/topicBrowserPages';

export interface AgentPageDeps {
  /** Too narrow for a chat window: the page stays a tab. */
  isMobile: boolean;
  topics: Record<string, { projectPath?: string | null; archived?: boolean } | undefined>;
  /** A layout already shows this page: it is not filed a second time. */
  layoutHolds: (contextId: string) => boolean;
  /** This window keeps the native view of a page filed off screen. */
  holdsNativeView?: (topicId: string) => boolean;
}

export function installUnmountedChatFiler(deps: () => AgentPageDeps): () => void {
  return registerUnmountedChatFiler((topicId, sheet) => {
    const { isMobile, topics, layoutHolds, holdsNativeView } = deps();
    const topic = topics[topicId];
    if (isMobile || !topic || topic.archived || layoutHolds(sheet.contextId)) return false;
    void loadTopicWindowStore().then(async (s) => {
      await s.ensureTopicWindowLoaded(topicId);
      // A page already filed only follows its address: the agent works on it
      // again and again, and that must not move the active sheet every time.
      if (s.findTopicHoldingSheet(sheet.contextId, topicId) === topicId) {
        s.topicBrowserWindow.updateSheet(topicId, sheet.contextId, { url: sheet.url });
      } else {
        s.topicBrowserWindow.open(topicId, { contextId: sheet.contextId, url: sheet.url, openedBy: 'agent' }, sheet.mode);
      }
      // Not held if the chat came on screen meanwhile, or the page is on loan.
      if (holdsNativeView?.(topicId) && !topicWindowOnScreen(topicId) && s.findTopicHoldingSheet(sheet.contextId, topicId) === topicId) {
        holdOffScreenPage({ topicId, contextId: sheet.contextId, url: sheet.url });
      }
    });
    return true;
  });
}

/** Where a page the server could not mount belongs: true when a chat took it. */
export function claimAgentPage(
  page: { contextId: string; url: string; hostTopicId?: string },
  deps: AgentPageDeps,
): boolean {
  const ownerTopicId = page.hostTopicId ?? (deps.topics[page.contextId] ? page.contextId : undefined);
  if (!ownerTopicId || deps.layoutHolds(page.contextId)) return false;
  return openInTopicWindow(ownerTopicId, {
    contextId: page.contextId,
    url: resolveBrowserNavigateUrl(page.url),
    openedBy: 'agent',
  });
}

/**
 * The server's order to host a chat's page (`useBackgroundBrowserHosts`): it is
 * filed like any other agent page, so the chat later adopts the same view.
 * False when nothing here takes it.
 */
export function fileOrderedChatPage(order: { chatTopicId: string; contextId: string; url: string }): boolean {
  const { chatTopicId, contextId, url } = order;
  // Asking for a page to be mounted is never a navigation: a sheet that has an
  // address keeps it, the server's may be older than the page.
  const known = getTopicPages().get(chatTopicId)?.find((t) => t.contextId === contextId)?.url;
  return openInTopicWindow(chatTopicId, { contextId, url: resolveBrowserNavigateUrl(known || url), openedBy: 'agent' });
}

/** The agent closed its page: its sheet goes too, wherever the window is. */
export async function closeAgentSheet(contextId: string, hostTopicId?: string): Promise<void> {
  releaseOffScreenPages((p) => p.contextId === contextId);
  const s = await loadTopicWindowStore();
  const owner = hostTopicId ?? contextId;
  await s.ensureTopicWindowLoaded(owner);
  const holder = s.findTopicHoldingSheet(contextId, owner);
  if (holder) s.topicBrowserWindow.close(holder, contextId);
}

/**
 * A page saved both as a pane and as a sheet of its chat goes back to the
 * window alone, moved and not reloaded. The focused pane waits, and so does any
 * pane on screen while the chat is not (the page would vanish from view); the
 * answer is true while one does.
 * Asked only of the panes found at load: one that appears later is a tab another
 * device (a phone) just opened, and the layout is shared.
 */
export async function reuniteDoubledPages(
  paneIds: string[],
  now: {
    topics: AgentPageDeps['topics'];
    focusedPaneId: string | null;
    onScreen?: (paneId: string) => boolean;
    holdsNativeView?: AgentPageDeps['holdsNativeView'];
  },
  done: Set<string>,
  release: (contextId: string) => boolean = releaseArrivedSheetFromLayout,
): Promise<boolean> {
  const { topics, focusedPaneId, onScreen = isPaneOnScreen, holdsNativeView } = now;
  // With the chat on screen the page only moves into its window, in view.
  const shown = (paneId: string, holder: string) =>
    paneId === focusedPaneId || (!topicWindowOnScreen(holder) && onScreen(paneId));
  let waiting = false;
  for (const paneId of paneIds) {
    const contextId = paneId.startsWith('browser:') ? paneId.slice('browser:'.length) : '';
    if (!contextId || !topics[contextId] || done.has(contextId)) continue;
    // A sub-agent's page is a sheet of its parent's window.
    const holder = findTopicOfPage(contextId, contextId) ?? contextId;
    if (shown(paneId, holder)) { waiting = true; continue; }
    const s = await loadTopicWindowStore();
    await s.ensureTopicWindowLoaded(holder);
    // Asked again: the person may have opened the tab while the window loaded.
    if (shown(paneId, holder)) { waiting = true; continue; }
    done.add(contextId);
    const sheet = s.getTopicWindow(holder).tabs.find((t) => t.contextId === contextId);
    if (!sheet || !release(contextId)) continue;
    // The leaving pane closes its view unless somebody takes it over.
    if (holdsNativeView?.(holder) && !topicWindowOnScreen(holder)) {
      holdOffScreenPage({ topicId: holder, contextId, url: sheet.url });
    }
  }
  return waiting;
}
