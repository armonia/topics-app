/**
 * Dragging a project row in and out of a folder (a project that has merged
 * children). Pure: board ids in, gesture out. Folders are born from the project
 * menu; dropping on a plain project never creates one by accident.
 */
import type { BoardFamilyLink } from '../../../shared/project-family';

export type FolderDrop =
  | { kind: 'into'; child: string; folder: string }
  | { kind: 'out'; child: string };

export function resolveFolderDrop(
  links: readonly BoardFamilyLink[],
  dragged: string,
  /** Board id of the folder under the cursor (its row or its open list), null elsewhere. */
  over: string | null,
): FolderDrop | null {
  const merged = links.filter((l) => l.mode === 'accorpa');
  const home = merged.find((l) => l.projectId === dragged)?.parentProjectId ?? null;
  // A destination is a folder the person sees: a linked worktree merged under a
  // project does not make it one. What is dragged counts every child, since the
  // server refuses to nest a project that has any.
  const members = merged.filter((l) => l.linkedCheckout === false);
  const isFolder = (id: string) => members.some((l) => l.parentProjectId === id);
  const hasChildren = (id: string) => merged.some((l) => l.parentProjectId === id);
  // A member's own row is inside its folder: over it means over the folder.
  const target = over === null ? null : members.find((l) => l.projectId === over)?.parentProjectId ?? (isFolder(over) ? over : null);
  if (target !== null) {
    if (target === home || target === dragged || hasChildren(dragged)) return null;
    return { kind: 'into', child: dragged, folder: target };
  }
  return home === null ? null : { kind: 'out', child: dragged };
}
