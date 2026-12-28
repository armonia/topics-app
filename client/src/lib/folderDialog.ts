/** The one «new folder / edit folder» dialog: the menu that asks for it closes, so it lives outside the menu. */
import { useSyncExternalStore } from 'react';

export interface FolderDialogRequest {
  title: string;
  name: string;
  color: string | null;
  icon: string | null;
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
