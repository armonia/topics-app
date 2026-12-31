/**
 * What the column draws for a family and its filing. The server half (who holds
 * the place after a merge) is in `native/server-projects/src/writes_tests.rs`.
 *
 * @covers PROJECT-FILING-01
 */
import { describe, expect, test } from 'bun:test';
import { projectIdForPath } from '../../../shared/board';
import type { SidebarFolderTree } from '../../../shared/sidebar-folders';
import type { SidebarItem } from './buildSidebarItems';
import { buildFolderRows, withoutFiled } from './sidebarFolderRows';
import { emptyProject, foldMergedProjects } from './sidebarProjectFamilies';

const PARENT = '/p/art';
const CHILD = '/p/art/scope';

/** The names in the folder and outside it, with the folder's place held by `filedPath`. */
function drawn(filedPath: string) {
  const chat: SidebarItem = { ...emptyProject('/p/x', false), id: 'c1', type: 'chat', name: 'series', projectPath: undefined };
  const items = foldMergedProjects(
    [{ ...emptyProject(CHILD, false), children: [chat] }],
    new Map([[projectIdForPath(CHILD), projectIdForPath(PARENT)]]),
    { pathOfBoard: (id) => (id === projectIdForPath(PARENT) ? PARENT : CHILD), isFolderMember: () => true },
  );
  const tree: SidebarFolderTree = {
    folders: [{ id: 'lab', name: 'Lab', color: null, icon: null, parentId: null, open: true, position: 0 }],
    items: [{ key: `project:${filedPath}`, folderId: 'lab', position: 0 }],
  };
  const rows = buildFolderRows(items, tree, { missing: () => null });
  // The top rows lose their id here so that only what is filed *inside* them is taken out, as the column draws it.
  const names = (list: readonly SidebarItem[]): unknown[] => list.map((i) => (i.children?.length ? [i.name, names(i.children)] : i.name));
  return { inFolder: names(withoutFiled(rows.roots[0]!.items.map((i) => ({ ...i, id: '' })), rows.filed)), outside: names(withoutFiled(items, rows.filed)) };
}

describe('a filed project merged into a parent', () => {
  test('while the child holds the place, it is pulled out and the parent stays outside', () => {
    expect(drawn(CHILD)).toEqual({ inFolder: [['scope', ['series']]], outside: ['art'] });
  });

  test('once the parent holds it, the folder shows parent, child and chat', () => {
    expect(drawn(PARENT)).toEqual({ inFolder: [['art', [['scope', ['series']]]]], outside: [] });
  });
});
