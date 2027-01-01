/**
 * The sidebar folders, one copy for every surface. The server holds them, so
 * order and open/closed are the same on every device: a change is drawn at once,
 * sent, and the answer replaces it; other windows learn of it by frame.
 */
import { useSyncExternalStore } from 'react';
import { apiFetch } from './shell/net';
import { subscribeFrames } from './wsFrameBus';
import { getMergedProjectKeys, subscribeBoardProjects } from './boardProjectsStore';
import { standInParents, type DrawnFolders } from './sidebarFolderStandIns';
import {
  EMPTY_FOLDER_TREE,
  folderOfEntry,
  folderPath,
  moveEntry,
  type FolderEntryRef,
  type SidebarFolderTree,
} from '../../../shared/sidebar-folders';

const BASE = '/api/sidebar-folders';
/** How long after a missed fold it is sent again. */
const RETRY_MS = 3000;

let tree: SidebarFolderTree = EMPTY_FOLDER_TREE;
let loaded = false;
/** Writes on their way: a read that started before them must not undo their optimistic draw. */
let writing = 0;
/** Moves with every write: an answer to a read that began before one is stale, however late it lands. */
let writes = 0;
let reading: Promise<void> | null = null;
let readAgain = false;
/** Folds the person made and the server has not taken yet: no answer and no read draws over them (LAYOUT-50). */
const owed = new Map<string, boolean>();
const listeners = new Set<() => void>();

function publish(read: SidebarFolderTree): void {
  const next = owed.size === 0 ? read : { ...read, folders: read.folders.map((f) => ({ ...f, open: owed.get(f.id) ?? f.open })) };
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
  // A project or chat that was archived, restored or deleted changes what a folder lists.
  subscribeFrames(() => { void refreshSidebarFolders(); }, {
    types: ['sidebar-folders:updated', 'project:archived', 'project:updated', 'project:deleted', 'topic:updated', 'topic:archived', 'topic:deleted'],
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
  const unmerge = subscribeBoardProjects(cb);
  return () => { listeners.delete(cb); unmerge(); };
}

let drawnFrom: readonly unknown[] = [];
let drawn: DrawnFolders;
function draw(): DrawnFolders {
  const merged = getMergedProjectKeys();
  if (drawnFrom[0] !== tree || drawnFrom[1] !== merged) {
    drawnFrom = [tree, merged];
    drawn = standInParents(tree, merged);
  }
  return drawn;
}

/** The folders as drawn: an unfiled parent sits where its filed, merged project is (PROJECT-FILING-01). */
export const getSidebarFolders = (): SidebarFolderTree => draw().tree;

/** The entry a write is about: a parent drawn in a child's place moves the child's filing, the only one stored. */
export function storedFolderRef(ref: FolderEntryRef): FolderEntryRef {
  const child = 'item' in ref ? draw().standsFor.get(ref.item) : undefined;
  return child === undefined ? ref : { item: child };
}

export function useSidebarFolders(): SidebarFolderTree {
  return useSyncExternalStore(subscribeSidebarFolders, getSidebarFolders, getSidebarFolders);
}

async function send(method: 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown, drawn?: SidebarFolderTree): Promise<SidebarFolderTree & { folderId?: string }> {
  const before = tree;
  writing++;
  const mine = ++writes;
  if (drawn) publish(drawn);
  try {
    const res = await apiFetch(`${BASE}${path}`, {
      method,
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const answer = (await res.json().catch(() => null)) as (SidebarFolderTree & { folderId?: string; error?: string }) | null;
    if (!res.ok || !isTree(answer)) throw Object.assign(new Error(answer?.error ?? `HTTP ${res.status}`), { refused: res.status < 500 });
    // A later write is on its way: its answer has this one in it, this one does not have it.
    if (mine === writes) publish(asTree(answer));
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

export async function patchSidebarFolder(id: string, patch: { name?: string; color?: string | null; icon?: string | null; open?: boolean }): Promise<unknown> {
  const { open } = patch;
  if (open !== undefined) owed.set(id, open);
  try {
    const answer = await send('PATCH', `/${encodeURIComponent(id)}`, patch, { ...tree, folders: tree.folders.map((f) => (f.id === id ? { ...f, ...patch } : f)) });
    if (owed.get(id) === open) owed.delete(id);
    return answer;
  } catch (err) {
    // Refused, the server's own state is the right one. A server that is away learns it when it is back: nothing to say.
    if (open === undefined || (err as { refused?: boolean }).refused) { owed.delete(id); throw err; }
    setTimeout(() => { if (owed.get(id) === open) void patchSidebarFolder(id, { open }).catch(() => {}); }, RETRY_MS);
  }
}

/** Heard by the app shell: the column opens, or the drawer on a phone. */
export const SHOW_COLUMN_EVENT = 'topics:show-column';

async function openPath(id: string | null): Promise<void> {
  for (const folder of folderPath(tree.folders, id)) {
    if (!folder.open) await patchSidebarFolder(folder.id, { open: true });
  }
}

/** Opens the folders that hold a row: the person went to it. */
export const openFoldersAround = (item: string): Promise<void> => openPath(folderOfEntry(tree, { item }));

/** Opens the column, the folder and the ones that hold it, and brings it into view (⌘K, a pinned folder). */
export async function revealSidebarFolder(id: string): Promise<void> {
  window.dispatchEvent(new Event(SHOW_COLUMN_EVENT));
  await openPath(id);
  requestAnimationFrame(() => {
    document.querySelector(`[data-sidebar-folder="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest' });
  });
}

export function deleteSidebarFolder(id: string): Promise<unknown> {
  return send('DELETE', `/${encodeURIComponent(id)}`);
}
