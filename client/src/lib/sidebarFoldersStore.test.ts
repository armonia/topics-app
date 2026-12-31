/**
 * The column reads the folders from the server. An answer that is no folder tree
 * is no answer: what is on screen stays.
 *
 * @covers TOPIC-FOLDER-01, PROJECT-FILING-01
 */
import { afterAll, expect, test } from 'bun:test';
import { getSidebarFolders, moveInSidebarFolders, refreshSidebarFolders, subscribeSidebarFolders } from './sidebarFoldersStore';
import { dispatchFrame } from './wsFrameBus';

const realFetch = globalThis.fetch;
afterAll(() => { globalThis.fetch = realFetch; });
const answer = (body: unknown): void => {
  globalThis.fetch = (async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
};
const TREE = { folders: [{ id: 'f', name: 'Work', color: null, icon: null, parentId: null, open: true, position: 0 }], items: [] };

test('an answer of another shape leaves the folders as they were', async () => {
  for (const odd of [{}, [], null, { folders: [] }, { items: [] }]) {
    answer(odd);
    await refreshSidebarFolders();
    expect(getSidebarFolders()).toEqual({ folders: [], items: [] });
  }
  answer(TREE);
  await refreshSidebarFolders();
  expect(getSidebarFolders()).toEqual(TREE);
  answer({});
  await refreshSidebarFolders();
  expect(getSidebarFolders()).toEqual(TREE);
});

test('a move answered with another shape is refused and undone', async () => {
  answer({});
  await expect(moveInSidebarFolders({ item: 'project:/w/a' }, 'f')).rejects.toThrow('HTTP 200');
  expect(getSidebarFolders()).toEqual(TREE);
});

test('a new project can be born filed: its frame reads the folders again', async () => {
  const unsubscribe = subscribeSidebarFolders(() => {});
  const filed = { ...TREE, items: [{ key: 'project:/w/new', folderId: 'f', position: 0 }] };
  answer(filed);
  dispatchFrame({ type: 'project:new' });
  await new Promise((done) => setTimeout(done, 0));
  expect(getSidebarFolders()).toEqual(filed);
  unsubscribe();
});
