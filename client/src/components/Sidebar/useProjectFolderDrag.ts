/**
 * The sidebar column's side of `lib/projectFolderDrop.ts`: capture handlers, so
 * the folder row, its list and its pinned tile are one target and no row needs
 * a handler of its own.
 */
import { useCallback, useRef, type DragEvent } from 'react';
import { useT } from '../../hooks/useT';
import { useToast } from '../Shared/Toast';
import { DND_TYPES } from '../../lib/dndTypes';
import { draggedPaneId } from '../../lib/dragPayload';
import { getProjectPathFromPaneId } from '../../state/pane/adapters';
import { boardIdForPath } from '../../lib/board';
import { errMessage } from '../../lib/errMessage';
import { listProjectRows, setProjectFamily } from '../../lib/projectFamilyApi';
import { refreshBoardFamilies, useBoardFamilies } from '../../lib/boardProjectsStore';
import { resolveFolderDrop, type FolderDrop } from '../../lib/projectFolderDrop';
import { boardIdOfRow } from '../../../../shared/project-family';

const FOLDER_SELECTOR = '[data-project-folder], [data-pinned-tile^="project:"], [data-pinned-expansion^="project:"]';

/** Board id of the project drawn under the cursor, if any. */
function boardUnder(target: EventTarget): string | null {
  const el = (target as Element).closest?.(FOLDER_SELECTOR);
  if (!el) return null;
  const direct = el.getAttribute('data-project-folder');
  if (direct) return direct;
  const key = el.getAttribute('data-pinned-tile') ?? el.getAttribute('data-pinned-expansion');
  return key ? boardIdForPath(key.slice('project:'.length)) : null;
}

export function useProjectFolderDrag(onTakenOut: (projectPath: string) => void) {
  const links = useBoardFamilies();
  const tr = useT();
  const toast = useToast();
  const marked = useRef<Element | null>(null);

  /** Outlines the folder that would take the drop (`index.css`), row or tile alike. */
  const mark = useCallback((el: Element | null) => {
    if (marked.current === el) return;
    marked.current?.removeAttribute('data-folder-drop');
    el?.setAttribute('data-folder-drop', '');
    marked.current = el;
  }, []);

  const gestureOf = useCallback((e: DragEvent): { drop: FolderDrop; path: string } | null => {
    const types = e.dataTransfer.types;
    if (!types.includes(DND_TYPES.PANEL_ID) || types.includes(DND_TYPES.PINNED_TILE)) return null;
    const paneId = draggedPaneId();
    const path = paneId ? getProjectPathFromPaneId(paneId) : null;
    if (!path) return null;
    const drop = resolveFolderDrop(links, boardIdForPath(path), boardUnder(e.target));
    // Over the pinned section, away from the folder, the gesture is «pin this»: leave it alone.
    if (!drop || (drop.kind === 'out' && (e.target as Element).closest?.('[data-testid="sidebar-pinned-section"]'))) return null;
    return { drop, path };
  }, [links]);

  const onDragOverCapture = useCallback((e: DragEvent) => {
    const gesture = gestureOf(e);
    mark(gesture?.drop.kind === 'into' ? (e.target as Element).closest(FOLDER_SELECTOR) : null);
    if (!gesture) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'move';
  }, [gestureOf, mark]);

  const onDropCapture = useCallback((e: DragEvent) => {
    mark(null);
    const gesture = gestureOf(e);
    if (!gesture) return;
    e.preventDefault();
    e.stopPropagation();
    const { drop, path } = gesture;
    void (async () => {
      try {
        const rows = await listProjectRows();
        const rowOf = (board: string) => rows.find((r) => boardIdOfRow(r) === board);
        const child = rowOf(drop.child);
        const folder = drop.kind === 'into' ? rowOf(drop.folder) : null;
        if (!child || folder === undefined) return;
        const was = { parentId: child.parentId ?? null, mergeMode: child.mergeMode ?? 'accorpa' };
        await setProjectFamily(child.id, folder ? { parentId: folder.id, mergeMode: 'accorpa' } : { parentId: null });
        await refreshBoardFamilies();
        toast.success(tr('folders.moved', { to: folder ? folder.name : tr('folders.firstLevel') }), 8000, {
          label: tr('sidebar.undo'),
          onClick: () => {
            setProjectFamily(child.id, was.parentId ? was : { parentId: null })
              .then(() => refreshBoardFamilies())
              .catch((err: unknown) => toast.error(tr('family.failed', { why: errMessage(err) })));
          },
        });
        if (!folder) onTakenOut(path);
      } catch (err) {
        toast.error(tr('family.failed', { why: err instanceof Error ? err.message : String(err) }));
      }
    })();
  }, [gestureOf, mark, onTakenOut, toast, tr]);

  const onDragEndCapture = useCallback(() => mark(null), [mark]);

  return { onDragOverCapture, onDropCapture, onDragEndCapture };
}
