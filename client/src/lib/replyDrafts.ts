/**
 * The half-written reply to a card: kept on the server ONLY, in one map, so it
 * is the same text in the card, in its drawer and on another device. No browser
 * copy: a reply sent from the phone must not come back on the computer.
 */
import { uiGet, uiPutDebounced } from './boardDraftsIO';

const KEY = 'board-task-drafts';
const CAP = 50;
/** An edit younger than this may not have reached the server yet: it wins a re-read. */
const IN_FLIGHT_MS = 3000;

let cache: Record<string, string> = {};
let loading: Promise<void> | null = null;
let loaded = false;
const edits = new Map<string, number>();
const listeners = new Set<() => void>();
const notify = (): void => { for (const l of listeners) l(); };

function persist(immediate: boolean): void {
  // Bounded map: drop the oldest entries past the cap (insertion order).
  const keys = Object.keys(cache);
  for (let i = 0; i < keys.length - CAP; i++) delete cache[keys[i]];
  uiPutDebounced(KEY, cache, immediate ? 0 : 800);
}

/** Read the map again: the server wins, except over what was just typed here. */
export function refreshReplyDrafts(): Promise<void> {
  if (loading) return loading;
  const started = Date.now();
  loading = uiGet<Record<string, string>>(KEY).then((server) => {
    loading = null;
    const next = { ...(server ?? (loaded ? cache : {})) };
    const early = !loaded;
    loaded = true;
    for (const [taskId, at] of edits) {
      if (at < started - IN_FLIGHT_MS) { edits.delete(taskId); continue; }
      if (cache[taskId]) next[taskId] = cache[taskId];
      else delete next[taskId];
    }
    cache = next;
    // Typed before the first read: nothing was sent yet, or it would wipe the others.
    if (early && edits.size > 0) persist(false);
    notify();
  });
  return loading;
}

export const peekReplyDraft = (taskId: string): string => cache[taskId] ?? '';

export function setReplyDraft(taskId: string, text: string): void {
  if (peekReplyDraft(taskId) === text && loaded) return;
  edits.set(taskId, Date.now());
  if (text) cache[taskId] = text;
  else delete cache[taskId];
  if (loaded) persist(!text);
  else void refreshReplyDrafts();
  notify();
}

// Back in front: another device may have sent the reply meanwhile.
const onReturn = (): void => {
  if (document.visibilityState !== 'hidden') void refreshReplyDrafts();
};

export function subscribeReplyDrafts(listener: () => void): () => void {
  if (listeners.size === 0 && typeof window !== 'undefined') {
    window.addEventListener?.('focus', onReturn);
  }
  listeners.add(listener);
  if (!loaded) void refreshReplyDrafts();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && typeof window !== 'undefined') window.removeEventListener?.('focus', onReturn);
  };
}

/** @internal Tests only. */
export function __resetReplyDrafts(): void {
  cache = {};
  loading = null;
  loaded = false;
  edits.clear();
  listeners.clear();
}
