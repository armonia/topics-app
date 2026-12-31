/**
 * A project merged into a parent with no folder: the column draws the parent in
 * the child's place, and nothing the person filed is rewritten.
 *
 * @covers PROJECT-FILING-01
 */
import { afterAll, expect, test } from 'bun:test';
import { getSidebarFolders, refreshSidebarFolders, storedFolderRef } from './sidebarFoldersStore';
import { refreshBoardFamilies } from './boardProjectsStore';
import { buildFolderRows } from './sidebarFolderRows';
import { emptyProject, foldMergedProjects } from './sidebarProjectFamilies';
import { boardIdForPath } from './board';

const realFetch = globalThis.fetch;
// The stores live as long as the process: the next file finds them empty again.
afterAll(async () => {
  [stored, registered] = [{ folders: [], items: [] }, []];
  await read();
  globalThis.fetch = realFetch;
});

const [art, scope] = ['/w/art', '/w/art/scope'];
const [parent, child] = [boardIdForPath(art), boardIdForPath(scope)];
const filed = {
  folders: [{ id: 'lab', name: 'Lab', color: null, icon: null, parentId: null, open: true, position: 0 }],
  items: [{ key: `project:${scope}`, folderId: 'lab', position: 0 }],
};
let stored: { folders: unknown[]; items: unknown[] } = filed;
let mode: 'accorpa' | 'separa' = 'accorpa';
let registered = [art, scope];
const sent: string[] = [];
globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
  if (init?.method && init.method !== 'GET') sent.push(String(url));
  const body = String(url).includes('sidebar-folders')
    ? stored
    : {
        projects: registered.map((path) => ({ projectId: boardIdForPath(path), name: path.split('/').pop(), path })),
        families: registered.includes(art) ? [{ projectId: child, parentProjectId: parent, mode, linkedCheckout: false }] : [],
      };
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}) as unknown as typeof fetch;

const read = async () => { await refreshBoardFamilies(); await refreshSidebarFolders(); };
const drawnKeys = () => getSidebarFolders().items.map((i) => i.key);

test('merged, the parent is drawn in the folder with the child inside; apart, each is where it was', async () => {
  await read();
  expect(drawnKeys()).toEqual([`project:${art}`]);
  const items = foldMergedProjects([emptyProject(art, false)], new Map([[child, parent]]), {
    pathOfBoard: () => scope,
    isFolderMember: () => true,
  });
  const rows = buildFolderRows(items, getSidebarFolders(), { missing: () => null });
  expect(rows.roots[0]!.items.map((r) => r.id)).toEqual([`project:${art}`]);
  expect(rows.roots[0]!.items[0]!.children!.map((r) => r.id)).toEqual([`project:${scope}`]);
  // A gesture on the drawn parent is a gesture on the only stored filing.
  expect(storedFolderRef({ item: `project:${art}` })).toEqual({ item: `project:${scope}` });

  for (const apart of [() => { mode = 'separa'; }, () => { registered = [scope]; }]) {
    mode = 'accorpa';
    registered = [art, scope];
    apart();
    await read();
    expect(drawnKeys()).toEqual([`project:${scope}`]);
    expect(getSidebarFolders()).toEqual(filed);
  }
  expect(sent).toEqual([]);
});
