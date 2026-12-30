/** The one «new folder / edit folder» dialog: the menu that asks for it closes, so it lives outside the menu. */
import { useSyncExternalStore } from 'react';
import type { SidebarFolder } from '../../../shared/sidebar-folders';

/** The colours a folder can take. */
export const FOLDER_COLORS = ['#6366f1', '#0ea5e9', '#10b981', '#f59e0b', '#ef4444', '#ec4899', '#8b5cf6', '#64748b'] as const;

/** Amber and red are a row's own states («needs you», «error»), so nobody is offered them: they can still be picked. */
const OFFERED = ['#10b981', '#8b5cf6', '#ec4899', '#0ea5e9', '#6366f1', '#64748b'] as const satisfies readonly (typeof FOLDER_COLORS)[number][];

/** The colour a new folder starts with: the one its neighbours and the folder around it use least, then everybody. */
export function suggestFolderColor(folders: readonly Pick<SidebarFolder, 'id' | 'color' | 'parentId'>[], parentId: string | null): string {
  const uses = (color: string, among: typeof folders) => among.filter((f) => f.color === color).length;
  const beside = folders.filter((f) => f.parentId === parentId || f.id === parentId);
  const cost = (color: string) => uses(color, beside) * (folders.length + 1) + uses(color, folders);
  return OFFERED.reduce<string>((best, color) => (cost(color) < cost(best) ? color : best), OFFERED[0]);
}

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
