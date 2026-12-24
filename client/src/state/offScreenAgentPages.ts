/**
 * THE NATIVE VIEW OF AN AGENT'S PAGE WHOSE CHAT IS NOT ON SCREEN.
 *
 * On the desktop app a page is drawn by a native view that exists only while a
 * panel is mounted; a sheet filed for a chat nobody opened would otherwise be
 * driven on the server's invisible browser, a different page from the one the
 * person later opens. These pages are mounted off screen (`OffScreenAgentPages`)
 * until their chat takes them, moved and not reloaded (TOPIC-BROWSER-06).
 */
import { beginNativeViewMove } from '../lib/shell/nativeBrowserViews';
import { onTopicWindowDoor } from '../lib/topicWindowDoor';
import { getTopicPages, subscribeTopicPages } from './topicBrowserPages';

export interface HeldPage {
  topicId: string;
  contextId: string;
  url: string;
}

/** Each one is a live webview: the oldest goes past this. */
export const MAX_HELD_PAGES = 6;

let held: readonly HeldPage[] = [];
const listeners = new Set<() => void>();

function set(next: readonly HeldPage[]): void {
  held = next;
  for (const listener of listeners) listener();
}

export function holdOffScreenPage(page: HeldPage): void {
  if (held.some((p) => p.contextId === page.contextId)) return;
  set([...held, page].slice(-MAX_HELD_PAGES));
}

export function releaseOffScreenPages(match: (page: HeldPage) => boolean): void {
  if (held.some(match)) set(held.filter((p) => !match(p)));
}

export const getOffScreenPages = (): readonly HeldPage[] => held;

export function subscribeOffScreenPages(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

// The chat came on screen: its window mounts the sheet and adopts the view, so
// letting go here must not close it.
onTopicWindowDoor((topicId) => {
  for (const page of held) if (page.topicId === topicId) beginNativeViewMove(page.contextId);
  releaseOffScreenPages((p) => p.topicId === topicId);
});

// A sheet closed or moved elsewhere (another device, an archive) lets its view go.
subscribeTopicPages((topicId) => {
  const tabs = getTopicPages().get(topicId) ?? [];
  releaseOffScreenPages((p) => p.topicId === topicId && !tabs.some((t) => t.contextId === p.contextId));
});
