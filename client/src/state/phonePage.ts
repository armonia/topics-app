/**
 * THE PAGE HELD OVER THE WHOLE SCREEN OF A PHONE.
 *
 * A phone draws no topic window, and a tab of the layout is shared with every
 * device: opening one would move the page on the Mac. So the page the chat
 * points at is shown here, on the same browser context, and nothing is written.
 *
 * It owns one history entry, on the same url: the phone's «back» closes the page
 * and the chat underneath is where it was left.
 */
import { useSyncExternalStore } from 'react';

export interface PhonePage {
  contextId: string;
  /** Loaded only if the context has no page yet. */
  url: string;
}

/** Key in `history.state` of the entry the open page owns. */
const ENTRY = 'phonePage';

let current: PhonePage | null = null;
const listeners = new Set<() => void>();

function set(next: PhonePage | null): void {
  current = next;
  for (const l of listeners) l();
}

const onEntry = (): boolean => !!(window.history.state as Record<string, unknown> | null)?.[ENTRY];

/** Back, or forward past it: whatever left our entry closes the page. */
function onPop(): void {
  if (current && !onEntry()) set(null);
}

export function openPhonePage(page: PhonePage): void {
  if (!current) window.history.pushState({ ...(window.history.state as object | null), [ENTRY]: true }, '');
  set(page);
}

/** The X and Escape: consume the entry, so «back» does not need pressing twice. */
export function closePhonePage(): void {
  if (onEntry()) window.history.back();
  else set(null);
}

export const getPhonePage = (): PhonePage | null => current;

export function usePhonePage(): PhonePage | null {
  return useSyncExternalStore((l) => {
    if (!listeners.size) window.addEventListener('popstate', onPop);
    listeners.add(l);
    return () => {
      listeners.delete(l);
      if (!listeners.size) window.removeEventListener('popstate', onPop);
    };
  }, getPhonePage, getPhonePage);
}
