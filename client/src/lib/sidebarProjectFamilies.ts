/**
 * Accorpa in the sidebar: the topics of a project merged into a parent sit under
 * the parent's entry, and the merged project no longer has a row of its own.
 *
 * Pure on purpose, like `buildSidebarItems`: rows in, rows out, no store. It runs
 * AFTER the builder, so every rule that decides which rows exist (open tabs,
 * unread, pins, archive) is already applied; this only moves rows between two
 * project entries and recomputes what the parent says about them.
 *
 * A child that is a folder of its own (not another checkout) is not flattened:
 * it becomes a project row INSIDE the parent's, listed even with nothing open.
 *
 * What stays as it was: `separa` links (the caller only passes merging ones), a
 * merged checkout the person pinned (they asked for its own row), and every row
 * whose parent has no entry and no known path (nothing to fold into). A pinned
 * project of a folder keeps its pin AND its place inside: the pin is a shortcut.
 */
import { projectIdForPath } from '../../../shared/board';
import { byAttentionThenActivity, type SidebarItem } from './buildSidebarItems';
import { folderName, getProjectLabel } from './projectLabel';

export interface FoldDeps {
  /** The folder of a board id, for a parent that has no entry yet (a parent with no topics of its own). */
  pathOfBoard?: (boardId: string) => string | undefined;
  /** True for a child drawn as its own row inside the parent's folder. */
  isFolderMember?: (boardId: string) => boolean;
  /** The name of the project, which its directory does not have to repeat. */
  nameOfBoard?: (boardId: string) => string | undefined;
  /** Projects whose folder was archived: with no row of their own they would be unreachable. */
  orphans?: readonly string[];
}

/** The row of a project with nothing open. */
export const emptyProject = (path: string, archived: boolean): SidebarItem => ({
  id: `project:${path}`,
  type: 'project',
  name: getProjectLabel(path),
  icon: 'folder',
  lastActivity: 0,
  notificationCount: 0,
  archived,
  projectPath: path,
  children: [],
});

const boardOf = (item: SidebarItem): string | null => (item.type === 'project' && item.projectPath ? projectIdForPath(item.projectPath) : null);

/**
 * `parentOf`: child board id to parent board id, for merging links only
 * (`mergedParentMap` in `shared/project-family.ts`).
 */
export function foldMergedProjects(
  items: readonly SidebarItem[],
  parentOf: ReadonlyMap<string, string>,
  deps: FoldDeps = {},
): SidebarItem[] {
  const orphans = deps.orphans ?? [];
  if (parentOf.size === 0 && orphans.length === 0) return items as SidebarItem[];

  const folded = new Map<string, SidebarItem[]>(); // parent board id -> merged child entries
  const kept: SidebarItem[] = [];
  const entryOfBoard = new Map<string, SidebarItem>();
  for (const item of items) {
    const board = boardOf(item);
    if (board) entryOfBoard.set(board, item);
  }

  for (const item of items) {
    const board = boardOf(item);
    const parentBoard = board ? parentOf.get(board) : undefined;
    const member = !!board && !!deps.isFolderMember?.(board);
    const canFold = parentBoard !== undefined && (!item.pinned || member) && (entryOfBoard.has(parentBoard) || deps.pathOfBoard?.(parentBoard) !== undefined);
    if (canFold) {
      const list = folded.get(parentBoard!) ?? [];
      list.push(item.pinned ? { ...item, pinOnly: undefined } : item);
      folded.set(parentBoard!, list);
    }
    // The pinned one stays on the first level too, for the pinned block.
    if (!canFold || item.pinned) kept.push(item);
  }
  // A folder lists every member, also the ones with no row of their own to move.
  for (const [childBoard, parentBoard] of parentOf) {
    if (!deps.isFolderMember?.(childBoard) || entryOfBoard.has(childBoard)) continue;
    const path = deps.pathOfBoard?.(childBoard);
    if (path === undefined || !(entryOfBoard.has(parentBoard) || deps.pathOfBoard?.(parentBoard) !== undefined)) continue;
    const list = folded.get(parentBoard) ?? [];
    list.push(emptyProject(path, false));
    folded.set(parentBoard, list);
  }
  const named = (item: SidebarItem): SidebarItem => ({ ...item, name: deps.nameOfBoard?.(boardOf(item)!) || item.name });
  for (const board of orphans) {
    const path = deps.pathOfBoard?.(board);
    if (path !== undefined && !entryOfBoard.has(board)) kept.push(named(emptyProject(path, false)));
  }
  if (folded.size === 0 && kept.length === items.length) return items as SidebarItem[];

  const merge = (parent: SidebarItem, kids: readonly SidebarItem[]): SidebarItem => {
    const isMember = (kid: SidebarItem) => !!deps.isFolderMember?.(boardOf(kid)!);
    const members = kids.filter(isMember).map((kid) => ({ ...named(kid), inFolder: true })).sort((a, b) => a.name.localeCompare(b.name));
    const moved = kids.filter((kid) => !isMember(kid)).flatMap((kid) => {
      // A checkout is told by its folder: its registered name would not say which copy it is.
      const label = folderName(kid.projectPath ?? kid.name);
      return (kid.children ?? []).map((row) => ({ ...row, viaProject: row.viaProject ?? label }));
    });
    // The folder's projects first, in a stable order; the chats after them.
    const children = [...members, ...[...(parent.children ?? []), ...moved].sort(byAttentionThenActivity)];
    const lit = [parent, ...kids].filter((p) => p.notificationCount > 0);
    return {
      ...parent,
      children,
      lastActivity: Math.max(parent.lastActivity, ...kids.map((k) => k.lastActivity)),
      notificationCount: [parent, ...kids].reduce((n, p) => n + p.notificationCount, 0),
      ...(lit.length > 0 ? { litSince: Math.max(...lit.map((p) => p.litSince ?? 0)) } : {}),
      // A project is archived when ALL its topics are, whichever entry they sit in.
      archived: parent.archived && kids.every((k) => k.archived),
      // Unpinning a folder with members does not delete its row.
      ...(members.length > 0 ? { pinOnly: undefined } : {}),
    };
  };

  const out: SidebarItem[] = [];
  const placed = new Set<string>();
  for (const item of kept) {
    const board = boardOf(item);
    const kids = board ? folded.get(board) : undefined;
    if (board && kids) {
      out.push(merge(item, kids));
      placed.add(board);
    } else {
      out.push(item);
    }
  }
  // A parent without an entry of its own: born from its first merged child, at the child's place.
  for (const [parentBoard, kids] of folded) {
    if (placed.has(parentBoard)) continue;
    const path = deps.pathOfBoard?.(parentBoard);
    if (path === undefined) continue;
    // Born archived unless a folder member says otherwise (`merge` takes the AND).
    const seed = emptyProject(path, !kids.some((k) => deps.isFolderMember?.(boardOf(k)!)));
    out.push(merge(seed, kids));
  }
  // The builder sorts the list lit-first then by activity; a merged parent now says more, so it goes back in order.
  return out.sort(byAttentionThenActivity);
}
