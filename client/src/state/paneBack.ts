/**
 * A page inside a pane that the phone's title row speaks for: while it is open the row says its name, and the back
 * arrow (and ⌘[) returns to the list it came from. Said by the page, read by the title and by the navigation trail.
 */
import { useSyncExternalStore } from 'react';

export interface PaneBack {
  title: string;
  /** Where one is in the list: «2 of 70». */
  detail?: string;
  back: () => void;
}

const pages = new Map<string, PaneBack>();
const listeners = new Set<() => void>();
const subscribe = (l: () => void): (() => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

export const getPaneBack = (paneId: string | undefined): PaneBack | undefined => (paneId ? pages.get(paneId) : undefined);

export const usePaneBack = (paneId: string | undefined): PaneBack | undefined =>
  useSyncExternalStore(subscribe, () => getPaneBack(paneId), () => undefined);

/** Claims the row for `paneId`; the returned function gives it back. */
export function setPaneBack(paneId: string, page: PaneBack): () => void {
  pages.set(paneId, page);
  for (const l of listeners) l();
  return () => {
    if (pages.get(paneId) !== page) return;
    pages.delete(paneId);
    for (const l of listeners) l();
  };
}
