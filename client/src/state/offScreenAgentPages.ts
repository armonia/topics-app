/**
 * THE NATIVE VIEW OF AN AGENT'S PAGE WHOSE CHAT IS NOT ON SCREEN.
 *
 * On the desktop app a page is drawn by a native view that exists only while a
 * panel is mounted; a sheet filed for a chat nobody opened would otherwise be
 * driven on the server's invisible browser, a different page from the one the
 * person later opens. These pages are kept off screen (`backgroundPaneHost`)
 * until their chat takes them, moved and not reloaded (TOPIC-BROWSER-06). A
 * card's tab whose drawer is closed is kept the same way (NATDEL-06): this list
 * is the one rule and the one cap for both.
 *
 * A view is a whole web process, so it stays only while the page is in use: once
 * the agent is done and the page is still it is let go, and mounted again when
 * the chat works again.
 */
import { beginNativeViewMove, nativeViewHolders } from '../lib/shell/nativeBrowserViews';
import { LOGIN_HOLD_MAX_MS, parsePendingLogin, TYPED_TEXT_JS } from '../lib/shell/pendingLogin';
import { tauriInvoke } from '../lib/shell/tauri';
import { onTopicWindowDoor } from '../lib/topicWindowDoor';
import { useSignalsStore } from './signals';
import { getTopicPages, subscribeTopicPages } from './topicBrowserPages';
import { isTopicShownInAnotherWindow, useWindowPresenceStore } from './windowPresence';

export interface HeldPage {
  topicId: string;
  contextId: string;
  url: string;
  /** A card's tab: no chat window holds it, and the server asks for it again. */
  card?: { agentTopicId?: string };
}

/** Past this the oldest idle page goes; never one in use or holding typed text. */
export const MAX_HELD_PAGES = 6;
/** How long a page stays mounted with nobody using it. */
export const IDLE_UNMOUNT_MS = 60_000;
/** A signal still on after this is taken as stuck: the page then counts as idle. */
const IN_USE_MAX_MS = 4 * 60 * 60_000;
const SWEEP_MS = 10_000;

let held: readonly HeldPage[] = [];
/** Let go while idle: mounted again when their chat's agent works again. */
let resting: readonly HeldPage[] = [];
const mirrored = new Set<string>();
/**
 * Cards whose agent ended its turn, by the server's word: the end of the stream
 * reaches this window later. True once the signal went off here too, so the next
 * one is a new turn.
 */
const turnEnded = new Map<string, boolean>();
const idleSince = new Map<string, number>();
/** Kept for a resting page too: it returns on a new turn, not on the stuck one. */
const inUseSince = new Map<string, number>();
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;

/** Another device watches this page through its view: it has to stay. */
export function markPageMirrored(contextId: string, on: boolean): void {
  if (on) mirrored.add(contextId);
  else mirrored.delete(contextId);
}

/** A turn open on the page's chat, or on the sub-agent that owns the page. */
const isAgentWorking = (page: HeldPage): boolean => !turnEnded.has(page.contextId) && hasOpenTurn(page);

export function hasOpenTurn(page: Omit<HeldPage, 'url'>): boolean {
  const s = useSignalsStore.getState();
  return [page.topicId, page.contextId, page.card?.agentTopicId].some((id) => !!id && (
    s.liveStreamTopics.has(id) || s.hydratedStreamTopics.has(id) || !!s.sessionActivity.get(id)?.tier));
}

function isInUse(page: HeldPage): boolean {
  return isAgentWorking(page)
    || mirrored.has(page.contextId)
    || useSignalsStore.getState().browserBusyPaneIds.has(`browser:${page.contextId}`);
}

function countsAsInUse(page: HeldPage, now: number): boolean {
  if (!isInUse(page)) {
    inUseSince.delete(page.contextId);
    return false;
  }
  const since = inUseSince.get(page.contextId) ?? now;
  inUseSince.set(page.contextId, since);
  return now - since < IN_USE_MAX_MS;
}

/** That pane keeps the page, and the app may sleep meanwhile: nothing to let go. */
const isMountedByPane = (page: HeldPage): boolean => nativeViewHolders(page.contextId) > 1;

/** The one rule for the cap and the expiry: what an unmount would lose. */
async function mustStay(page: HeldPage, now: number, hasTypedText: (contextId: string) => Promise<boolean>): Promise<boolean> {
  if (isMountedByPane(page) || countsAsInUse(page, now)) return true;
  const typed = now - (idleSince.get(page.contextId) ?? now) < LOGIN_HOLD_MAX_MS && await hasTypedText(page.contextId);
  // Asked again: the agent may have come back while the page was answering.
  return typed || countsAsInUse(page, now);
}

function set(next: readonly HeldPage[]): void {
  held = next;
  for (const map of [idleSince, turnEnded]) {
    for (const id of map.keys()) if (!held.some((p) => p.contextId === id)) map.delete(id);
  }
  if (held.length && !timer) {
    timer = setInterval(() => { void sweepOffScreenPages(Date.now()); }, SWEEP_MS);
  } else if (!held.length && timer) {
    clearInterval(timer);
    timer = null;
  }
  for (const listener of listeners) listener();
}

function rest(page: HeldPage): void {
  if (!page.card) resting = [...resting.filter((p) => p.contextId !== page.contextId), page];
  set(held.filter((p) => p.contextId !== page.contextId));
}

export function holdOffScreenPage(page: HeldPage): void {
  if (held.some((p) => p.contextId === page.contextId)) return;
  resting = resting.filter((p) => p.contextId !== page.contextId);
  inUseSince.delete(page.contextId);
  set([...held, page]);
  void makeRoom();
}

/** An agent has just worked on it: the wait before letting it go starts over. */
export function touchOffScreenPage(contextId: string): void {
  idleSince.delete(contextId);
  turnEnded.delete(contextId);
}

/**
 * The turn of a card's agent is over. Its page goes through the rule of every
 * other one, now and not after a minute: it closes, unless that would lose
 * something. True when it stays and nobody uses it: it waits, and waiting must
 * not keep the app awake.
 */
export async function endTurnOfPage(
  contextId: string,
  expired: boolean,
  now = Date.now(),
  hasTypedText: (contextId: string) => Promise<boolean> = holdsTypedText,
): Promise<boolean> {
  const page = held.find((p) => p.contextId === contextId);
  if (!page) return false;
  turnEnded.set(contextId, !hasOpenTurn(page));
  idleSince.set(contextId, expired ? now - LOGIN_HOLD_MAX_MS : now);
  const stays = await mustStay(page, now, hasTypedText);
  // Asked for again while the page was answering: a new turn has it.
  if (!turnEnded.has(contextId) || !held.includes(page)) return false;
  if (!stays) rest(page);
  return stays && !isInUse(page);
}

/** The newcomer was just opened by its agent: only older pages make room. */
async function makeRoom(): Promise<void> {
  for (const older of held.slice(0, -1)) {
    if (held.length <= MAX_HELD_PAGES) return;
    if (await mustStay(older, Date.now(), holdsTypedText)) continue;
    // Another page may have made room, or this one left, while it was answering.
    if (held.length > MAX_HELD_PAGES && held.includes(older)) rest(older);
  }
}

export function releaseOffScreenPages(match: (page: HeldPage) => boolean): void {
  resting = resting.filter((p) => !match(p));
  if (held.some(match)) set(held.filter((p) => !match(p)));
}

/** An unmount would lose a form, login or not, the agent left halfway. */
async function holdsTypedText(contextId: string): Promise<boolean> {
  try {
    return parsePendingLogin(await tauriInvoke<string>('browser_eval_js', { id: contextId, js: TYPED_TEXT_JS }));
  } catch {
    return false;
  }
}

/** Lets go of the pages that nobody has used for long enough. */
export async function sweepOffScreenPages(
  now: number,
  hasTypedText: (contextId: string) => Promise<boolean> = holdsTypedText,
): Promise<void> {
  for (const page of held) {
    if (isMountedByPane(page) || countsAsInUse(page, now)) {
      idleSince.delete(page.contextId);
      continue;
    }
    const since = idleSince.get(page.contextId) ?? now;
    idleSince.set(page.contextId, since);
    if (now - since < IDLE_UNMOUNT_MS) continue;
    if (!await mustStay(page, now, hasTypedText) && held.includes(page)) rest(page);
  }
}

export const getOffScreenPages = (): readonly HeldPage[] => held;

export function subscribeOffScreenPages(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

useSignalsStore.subscribe(() => {
  for (const page of held) {
    const wentOff = turnEnded.get(page.contextId);
    if (wentOff === undefined) continue;
    if (!hasOpenTurn(page)) turnEnded.set(page.contextId, true);
    else if (wentOff) turnEnded.delete(page.contextId);
  }
  for (const page of [...held, ...resting]) if (!isInUse(page)) inUseSince.delete(page.contextId);
  const resumed = (p: HeldPage) => isAgentWorking(p) && !inUseSince.has(p.contextId);
  for (const page of held) if (resumed(page)) idleSince.delete(page.contextId);
  for (const page of resting.filter(resumed)) {
    // The sheet followed the page while it was mounted: its address is the current one.
    const sheet = getTopicPages().get(page.topicId)?.find((t) => t.contextId === page.contextId);
    holdOffScreenPage({ ...page, url: sheet?.url || page.url });
  }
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
