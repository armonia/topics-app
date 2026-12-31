/**
 * The sidebar folders, one copy for every surface. The server holds them, so
 * order and open/closed are the same on every device: a change is drawn at once,
 * sent, and the answer replaces it; other windows learn of it by frame.
 */
import { useSyncExternalStore } from 'react';
import { apiFetch } from './shell/net';
import { subscribeFrames } from './wsFrameBus';
import {
  EMPTY_FOLDER_TREE,
  folderPath,
  moveEntry,
  type FolderEntryRef,
  type SidebarFolderTree,
} from '../../../shared/sidebar-folders';

const BASE = '/api/sidebar-folders';

let tree: SidebarFolderTree = EMPTY_FOLDER_TREE;
let loaded = false;
/** Writes on their way: a read that started before them must not undo their optimistic draw. */
let writing = 0;
/** Moves with every write: an answer to a read that began before one is stale, however late it lands. */
let writes = 0;
let reading: Promise<void> | null = null;
let readAgain = false;
const listeners = new Set<() => void>();

function publish(next: SidebarFolderTree): void {
  if (JSON.stringify(next) === JSON.stringify(tree)) return;
  tree = next;
  listeners.forEach((cb) => cb());
}

const asTree = (body: SidebarFolderTree): SidebarFolderTree => ({ folders: body.folders, items: body.items });

/** A server that does not know the folders may still answer 200 with something else: drawn as it
 *  came, it took the whole column down (`folders.length` of undefined). */
const isTree = (body: unknown): body is SidebarFolderTree =>
  Array.isArray((body as SidebarFolderTree | null)?.folders) && Array.isArray((body as SidebarFolderTree | null)?.items);

export function refreshSidebarFolders(): Promise<void> {
  if (reading) {
    readAgain = true;
    return reading;
  }
  reading = (async () => {
    do {
      readAgain = false;
      const began = writes;
      try {
        const res = await apiFetch(BASE, { credentials: 'same-origin' });
        if (!res.ok) continue;
        const body: unknown = await res.json();
        if (!isTree(body)) continue;
        // A write in flight publishes its own answer; one that finished meanwhile asks for a new read.
        if (writing > 0) continue;
        if (began !== writes) { readAgain = true; continue; }
        loaded = true;
        publish(asTree(body));
      } catch { /* kept as it was; the next frame or wake tries again */ }
    } while (readAgain);
    reading = null;
  })();
  return reading;
}

let armed = false;
function arm(): void {
  if (armed) return;
  armed = true;
  // A new project can be born filed; a project or chat that was archived, restored or deleted changes what a folder lists.
  subscribeFrames(() => { void refreshSidebarFolders(); }, {
    types: ['sidebar-folders:updated', 'project:new', 'project:archived', 'project:updated', 'project:deleted', 'topic:updated', 'topic:archived', 'topic:deleted'],
  });
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('online', () => { void refreshSidebarFolders(); });
    window.addEventListener('focus', () => { if (!loaded) void refreshSidebarFolders(); });
  }
}

export function subscribeSidebarFolders(cb: () => void): () => void {
  arm();
  listeners.add(cb);
  if (!loaded && !reading) void refreshSidebarFolders();
  return () => { listeners.delete(cb); };
}

export const getSidebarFolders = (): SidebarFolderTree => tree;

export function useSidebarFolders(): SidebarFolderTree {
  return useSyncExternalStore(subscribeSidebarFolders, getSidebarFolders, getSidebarFolders);
}

async function send(method: 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown, drawn?: SidebarFolderTree): Promise<SidebarFolderTree & { folderId?: string }> {
  const before = tree;
  writing++;
  writes++;
  if (drawn) publish(drawn);
  try {
    const res = await apiFetch(`${BASE}${path}`, {
      method,
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const answer = (await res.json().catch(() => null)) as (SidebarFolderTree & { folderId?: string; error?: string }) | null;
    if (!res.ok || !isTree(answer)) throw new Error(answer?.error ?? `HTTP ${res.status}`);
    publish(asTree(answer));
    return answer;
  } catch (err) {
    publish(before);
    void refreshSidebarFolders();
    throw err;
  } finally {
    writing--;
  }
}

export function moveInSidebarFolders(ref: FolderEntryRef, folderId: string | null, before: FolderEntryRef | null = null): Promise<unknown> {
  const drawn = moveEntry(tree, ref, folderId, before);
  return send('POST', '/move', { ref, folderId, before }, 'tree' in drawn ? drawn.tree : undefined);
}

export async function createSidebarFolder(input: { name: string; parentId: string | null; items?: string[] }): Promise<string> {
  return (await send('POST', '', input)).folderId!;
}

export function patchSidebarFolder(id: string, patch: { name?: string; color?: string | null; icon?: string | null; open?: boolean }): Promise<unknown> {
  return send('PATCH', `/${encodeURIComponent(id)}`, patch, { ...tree, folders: tree.folders.map((f) => (f.id === id ? { ...f, ...patch } : f)) });
}

/** Heard by the app shell: the column opens, or the drawer on a phone. */
export const SHOW_COLUMN_EVENT = 'topics:show-column';

/** Opens the column, the folder and the ones that hold it, and brings it into view (⌘K, a pinned folder). */
export async function revealSidebarFolder(id: string): Promise<void> {
  window.dispatchEvent(new Event(SHOW_COLUMN_EVENT));
  for (const folder of folderPath(tree.folders, id)) {
    if (!folder.open) await patchSidebarFolder(folder.id, { open: true });
  }
  requestAnimationFrame(() => {
    document.querySelector(`[data-sidebar-folder="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest' });
  });
}

export function deleteSidebarFolder(id: string): Promise<unknown> {
  return send('DELETE', `/${encodeURIComponent(id)}`);
}
