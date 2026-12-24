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
 * window alone, moved and not reloaded. The pane in front of the person waits.
 * Asked only of the panes found at load: one that appears later is a tab another
 * device (a phone) just opened, and the layout is shared.
 */
export async function reuniteDoubledPages(
  paneIds: string[],
  now: { topics: AgentPageDeps['topics']; focusedPaneId: string | null },
  done: Set<string>,
  release: (contextId: string) => boolean = releaseArrivedSheetFromLayout,
): Promise<void> {
  for (const paneId of paneIds) {
    const contextId = paneId.startsWith('browser:') ? paneId.slice('browser:'.length) : '';
    if (!contextId || !now.topics[contextId] || paneId === now.focusedPaneId || done.has(contextId)) continue;
    done.add(contextId);
    const s = await loadTopicWindowStore();
    await s.ensureTopicWindowLoaded(contextId);
    if (s.findTopicHoldingSheet(contextId, contextId)) release(contextId);
  }
}
