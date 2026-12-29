/**
 * WHICH OBJECT IS BEING RENAMED IN PLACE, and how its new name is saved.
 *
 * The command lives in a menu and the field in the object's own row, two trees
 * that share nothing: the menu is mounted at the root of the app and closes on
 * the click. It leaves the request here, and the row that draws the object
 * swaps its name for a `RenameField`.
 */
import { useSyncExternalStore } from 'react';

type Save = (name: string) => unknown;

let current: { id: string; save: Save } | null = null;
const listeners = new Set<() => void>();

function set(next: typeof current): void {
  current = next;
  for (const listener of listeners) listener();
}

export function startInlineRename(id: string, save: Save): void {
  set({ id, save: (name) => { givenNames.add(name); return save(name); } });
}

/** The names a person typed that no tab wears yet: the tab that takes one may
 *  change width, one whose title changed by itself may not (LAYOUT-TABS-01).
 *  Kept as text because a terminal's new name comes back from the server later,
 *  and more than one because two renames can be on their way together. */
const givenNames = new Set<string>();
/** Whether the person gave this name. True once: the tab that asks has taken it. */
export const takeGivenName = (name: string): boolean => givenNames.delete(name);

export function endInlineRename(id: string): void { if (current?.id === id) set(null); }

/** Ends the rename open anywhere, saving it, for a command that changes chat
 *  from the keyboard: a field in the column would stay open and keep the focus. */
export function leaveRenameField(): void {
  const active = document.activeElement;
  if (active instanceof HTMLElement && active.matches('[data-rename-field]')) active.blur();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** How to save the new name while the object is being renamed, else null. */
export function useInlineRename(id: string): Save | null {
  const read = () => (current?.id === id ? current.save : null);
  return useSyncExternalStore(subscribe, read, read);
}

/** The id being renamed, for a host that draws many objects and cannot ask for each. */
export function useInlineRenameId(): string | null {
  const read = () => current?.id ?? null;
  return useSyncExternalStore(subscribe, read, read);
}
