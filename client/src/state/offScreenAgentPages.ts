/**
 * THE NATIVE VIEW OF AN AGENT'S PAGE WHOSE CHAT IS NOT ON SCREEN.
 *
 * On the desktop app a page is drawn by a native view that exists only while a
 * panel is mounted; a sheet filed for a chat nobody opened would otherwise be
 * driven on the server's invisible browser, a different page from the one the
 * person later opens. These pages are mounted off screen (`OffScreenAgentPages`)
 * until their chat takes them, moved and not reloaded (TOPIC-BROWSER-06).
 *
 * A view is a whole web process, so it stays only while the page is in use: once
 * the agent is done and the page is still it is let go, and mounted again when
 * the chat works again.
 */
import { beginNativeViewMove } from '../lib/shell/nativeBrowserViews';
import { LOGIN_HOLD_MAX_MS, PENDING_LOGIN_JS, parsePendingLogin } from '../lib/shell/pendingLogin';
import { tauriInvoke } from '../lib/shell/tauri';
import { onTopicWindowDoor } from '../lib/topicWindowDoor';
import { useSignalsStore } from './signals';
import { getTopicPages, subscribeTopicPages } from './topicBrowserPages';
import { isTopicShownInAnotherWindow, useWindowPresenceStore } from './windowPresence';

export interface HeldPage {
  topicId: string;
  contextId: string;
  url: string;
}

/** Past this the oldest IDLE page goes; pages in use are never dropped. */
export const MAX_HELD_PAGES = 6;
/** How long a page stays mounted with nobody using it. */
export const IDLE_UNMOUNT_MS = 60_000;
const SWEEP_MS = 10_000;

let held: readonly HeldPage[] = [];
/** Let go while idle: mounted again when their chat's agent works again. */
let resting: readonly HeldPage[] = [];
const mirrored = new Set<string>();
const idleSince = new Map<string, number>();
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;

/** Another device watches this page through its view: it has to stay. */
export function markPageMirrored(contextId: string, on: boolean): void {
  if (on) mirrored.add(contextId);
  else mirrored.delete(contextId);
}

/** A turn open on the page's chat, or on the sub-agent that owns the page. */
function isAgentWorking(page: HeldPage): boolean {
  const s = useSignalsStore.getState();
  return [page.topicId, page.contextId].some((id) =>
    s.liveStreamTopics.has(id) || s.hydratedStreamTopics.has(id) || !!s.sessionActivity.get(id)?.tier);
}

function isInUse(page: HeldPage): boolean {
  return isAgentWorking(page)
    || mirrored.has(page.contextId)
    || useSignalsStore.getState().browserBusyPaneIds.has(`browser:${page.contextId}`);
}

function set(next: readonly HeldPage[]): void {
  held = next;
  for (const id of idleSince.keys()) if (!held.some((p) => p.contextId === id)) idleSince.delete(id);
  if (held.length && !timer) {
    timer = setInterval(() => { void sweepOffScreenPages(Date.now()); }, SWEEP_MS);
  } else if (!held.length && timer) {
    clearInterval(timer);
    timer = null;
  }
  for (const listener of listeners) listener();
}

function rest(page: HeldPage): void {
  resting = [...resting.filter((p) => p.contextId !== page.contextId), page];
  set(held.filter((p) => p.contextId !== page.contextId));
}

export function holdOffScreenPage(page: HeldPage): void {
  if (held.some((p) => p.contextId === page.contextId)) return;
  resting = resting.filter((p) => p.contextId !== page.contextId);
  set([...held, page]);
  // The newcomer was just opened by its agent: only older idle pages make room.
  for (const older of held.slice(0, -1)) {
    if (held.length <= MAX_HELD_PAGES) break;
    if (!isInUse(older)) rest(older);
  }
}

export function releaseOffScreenPages(match: (page: HeldPage) => boolean): void {
  resting = resting.filter((p) => !match(p));
  if (held.some(match)) set(held.filter((p) => !match(p)));
}

/** An unmount would lose a login the agent left typed halfway. */
async function holdsTypedLogin(contextId: string): Promise<boolean> {
  try {
    return parsePendingLogin(await tauriInvoke<string>('browser_eval_js', { id: contextId, js: PENDING_LOGIN_JS }));
  } catch {
    return false;
  }
}

/** Lets go of the pages that nobody has used for long enough. */
export async function sweepOffScreenPages(
  now: number,
  typedLogin: (contextId: string) => Promise<boolean> = holdsTypedLogin,
): Promise<void> {
  for (const page of held) {
    if (isInUse(page)) {
      idleSince.delete(page.contextId);
      continue;
    }
    const since = idleSince.get(page.contextId) ?? now;
    idleSince.set(page.contextId, since);
    if (now - since < IDLE_UNMOUNT_MS) continue;
    if (now - since < LOGIN_HOLD_MAX_MS && await typedLogin(page.contextId)) continue;
    // Asked again: the agent may have come back while the page was answering.
    if (held.includes(page) && !isInUse(page)) rest(page);
  }
}

export const getOffScreenPages = (): readonly HeldPage[] => held;

export function subscribeOffScreenPages(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

useSignalsStore.subscribe(() => {
  for (const page of held) if (isAgentWorking(page)) idleSince.delete(page.contextId);
  for (const page of resting.filter(isAgentWorking)) holdOffScreenPage(page);
});

// The chat came on screen: its window mounts the sheet and adopts the view, so
// letting go here must not close it.
onTopicWindowDoor((topicId) => {
  for (const page of held) if (page.topicId === topicId) beginNativeViewMove(page.contextId);
  releaseOffScreenPages((p) => p.topicId === topicId);
});

// The same when another window shows the chat (a detached login): that document
// drives the view now, and a panel left here would command it too.
useWindowPresenceStore.subscribe(() => {
  const gone = (p: HeldPage) => isTopicShownInAnotherWindow(p.topicId);
  for (const page of held) if (gone(page)) beginNativeViewMove(page.contextId, true);
  releaseOffScreenPages(gone);
});

// A sheet closed or moved elsewhere (another device, an archive) lets its view go.
subscribeTopicPages((topicId) => {
  const tabs = getTopicPages().get(topicId) ?? [];
  releaseOffScreenPages((p) => p.topicId === topicId && !tabs.some((t) => t.contextId === p.contextId));
});
