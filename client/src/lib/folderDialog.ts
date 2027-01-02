/** The one «new folder / edit folder» dialog: the menu that asks for it closes, so it lives outside the menu. */
import { useSyncExternalStore } from 'react';

/** The colours a folder can take. */
export const FOLDER_COLORS = ['#6366f1', '#0ea5e9', '#10b981', '#f59e0b', '#ef4444', '#ec4899', '#8b5cf6', '#64748b'] as const;

/** A project whose real icon the folder can wear. */
export interface FolderLogo { id: string; path: string; name: string }

export interface FolderDialogRequest {
  title: string;
  name: string;
  color: string | null;
  icon: string | null;
  /** The projects the folder holds, at any level. */
  logos: readonly FolderLogo[];
  submit: (answer: { name: string; color: string | null; icon: string | null }) => void;
}

let request: FolderDialogRequest | null = null;
const listeners = new Set<() => void>();
const subscribe = (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; };
const get = () => request;

export function openFolderDialog(next: FolderDialogRequest | null): void {
  request = next;
  listeners.forEach((cb) => cb());
}

export const useFolderDialog = (): FolderDialogRequest | null => useSyncExternalStore(subscribe, get, get);
