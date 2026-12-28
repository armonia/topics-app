/**
 * Drag and drop with the person's folders: into one, out to the first level,
 * between two, and to order what one holds. Capture handlers on the column, run
 * before the merged-project drag: a gesture they do not claim falls through.
 */
import { useCallback, useRef, type DragEvent } from 'react';
import { DND_TYPES } from '../../lib/dndTypes';
import { draggedPaneId } from '../../lib/dragPayload';
import { getProjectPathFromPaneId } from '../../state/pane/adapters';
import { ROW_ORDER_DRAG } from '../../lib/listOrder';
import { getSidebarFolders } from '../../lib/sidebarFoldersStore';
import { useFolderActions } from '../../hooks/useFolderActions';
import {
  folderOfEntry,
  isFolderRef,
  nextEntry,
  projectItemKey,
  refuseFolderParent,
  type FolderEntryRef,
} from '../../../../shared/sidebar-folders';
import type { Topic } from '../../types';

export const FOLDER_DRAG_TYPE = 'application/x-topics-folder';

/** `getData` is empty until the drop: the folder in flight waits here. */
let draggedFolder: string | null = null;
export function rememberDraggedFolder(id: string | null): void {
  draggedFolder = id;
}

interface Gesture {
  ref: FolderEntryRef;
  folderId: string | null;
  before: FolderEntryRef | null;
  /** The element outlined as the target. */
  mark: Element | null;
}

export function useSidebarFolderDrag(topics: Record<string, Topic>) {
  const { move } = useFolderActions();
  const marked = useRef<Element | null>(null);
  /** Only a row taken from a folder can be dragged out: a tab passing over the column unfiles nothing. */
  const fromFolder = useRef(false);

  const mark = useCallback((el: Element | null) => {
    if (marked.current === el) return;
    marked.current?.removeAttribute('data-folder-drop');
    el?.setAttribute('data-folder-drop', '');
    marked.current = el;
  }, []);

  const refOf = useCallback((types: readonly string[]): FolderEntryRef | null => {
    if (types.includes(FOLDER_DRAG_TYPE)) return draggedFolder ? { folder: draggedFolder } : null;
    if (types.includes(DND_TYPES.PINNED_TILE) || !(types.includes(DND_TYPES.PANEL_ID) || types.includes(ROW_ORDER_DRAG))) return null;
    const paneId = draggedPaneId();
    if (!paneId) return null;
    const path = getProjectPathFromPaneId(paneId);
    if (path) return { item: projectItemKey(path) };
    const topic = topics[paneId];
    return topic && !topic.projectPath ? { item: topic.id } : null;
  }, [topics]);

  const gestureOf = useCallback((e: DragEvent): Gesture | null => {
    const tree = getSidebarFolders();
    if (tree.folders.length === 0) return null;
    const ref = refOf(e.dataTransfer.types);
    if (!ref) return null;
    const target = e.target as Element;
    const lowerHalf = (el: Element, share = 0.5) => {
      const box = (el.firstElementChild ?? el).getBoundingClientRect();
      return e.clientY > box.top + box.height * share;
    };

    const head = target.closest('[data-sidebar-folder-head]');
    if (head) {
      const id = head.getAttribute('data-sidebar-folder-head')!;
      if (isFolderRef(ref)) {
        if (ref.folder === id) return null;
        // The top of a header is «before this folder», the rest of it «into».
        const box = head.getBoundingClientRect();
        if (e.clientY < box.top + box.height * 0.25) {
          const parent = tree.folders.find((f) => f.id === id)?.parentId ?? null;
          return refuseFolderParent(tree.folders, ref.folder, parent) ? null : { ref, folderId: parent, before: { folder: id }, mark: head };
        }
        if (refuseFolderParent(tree.folders, ref.folder, id)) return null;
      }
      return { ref, folderId: id, before: null, mark: head };
    }

    const entry = target.closest('[data-folder-entry]');
    if (entry) {
      const folderId = entry.getAttribute('data-folder-id')!;
      const at = { item: entry.getAttribute('data-folder-entry')! };
      if (isFolderRef(ref) && refuseFolderParent(tree.folders, ref.folder, folderId)) return null;
      return { ref, folderId, before: lowerHalf(entry) ? nextEntry(tree, at) : at, mark: entry };
    }

    // Anywhere else in the column: out of the folders. Over the pins the gesture is «pin this».
    if (!fromFolder.current || folderOfEntry(tree, ref) === null || target.closest('[data-testid="sidebar-pinned-section"], [data-sidebar-folder]')) return null;
    return { ref, folderId: null, before: null, mark: null };
  }, [refOf]);

  const onDragStartCapture = useCallback((e: DragEvent) => {
    const target = e.target as Element;
    fromFolder.current = !!target.closest?.('[data-folder-entry], [data-sidebar-folder-head]');
  }, []);

  /** True when the gesture is a folder gesture: the other drag handlers stay out. */
  const onDragOver = useCallback((e: DragEvent): boolean => {
    const gesture = gestureOf(e);
    mark(gesture?.mark ?? null);
    if (!gesture) return false;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'move';
    return true;
  }, [gestureOf, mark]);

  const onDrop = useCallback((e: DragEvent): boolean => {
    mark(null);
    const gesture = gestureOf(e);
    if (!gesture) return false;
    e.preventDefault();
    e.stopPropagation();
    move(gesture.ref, gesture.folderId, gesture.before);
    return true;
  }, [gestureOf, mark, move]);

  const onDragEnd = useCallback(() => { mark(null); draggedFolder = null; fromFolder.current = false; }, [mark]);

  return { onDragStartCapture, onDragOver, onDrop, onDragEnd };
}
