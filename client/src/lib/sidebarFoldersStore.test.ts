/**
 * The column reads the folders from the server. An answer that is no folder tree
 * is no answer: what is on screen stays.
 *
 * @covers TOPIC-FOLDER-01, LAYOUT-50
 */
import { afterAll, expect, test } from 'bun:test';
import { getSidebarFolders, moveInSidebarFolders, patchSidebarFolder, refreshSidebarFolders } from './sidebarFoldersStore';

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

test('a folder shut stays shut: the answer to another write, a server that is away, a list that says open', async () => {
  const two = (a: boolean, b: boolean) => ({ folders: [{ ...TREE.folders[0]!, open: a }, { ...TREE.folders[0]!, id: 'g', open: b }], items: [] });
  const opened = () => getSidebarFolders().folders.map((f) => f.open);
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  answer(two(true, true));
  await refreshSidebarFolders();
  // Two shut, the first answer written before the second press and landing last.
  const waiting: ((r: Response) => void)[] = [];
  globalThis.fetch = (() => new Promise<Response>((done) => { waiting.push(done); })) as unknown as typeof fetch;
  const first = patchSidebarFolder('f', { open: false });
  const second = patchSidebarFolder('g', { open: false });
  expect(opened()).toEqual([false, false]);
  waiting[1]!(reply(two(false, false)));
  await second;
  waiting[0]!(reply(two(false, true)));
  await first;
  expect(opened()).toEqual([false, false]);
  // Away: nothing to say to the person, and a list read meanwhile does not open it.
  answer(two(true, true));
  await patchSidebarFolder('f', { open: true });
  globalThis.fetch = (async (_: unknown, init?: RequestInit) => (init?.method === 'PATCH' ? reply({ error: 'restarting' }, 503) : reply(two(true, true)))) as unknown as typeof fetch;
  await patchSidebarFolder('f', { open: false });
  await refreshSidebarFolders();
  expect(opened()).toEqual([false, true]);
  // Refused: the server's own state comes back.
  globalThis.fetch = (async (_: unknown, init?: RequestInit) => (init?.method === 'PATCH' ? reply({ error: 'gone' }, 404) : reply(two(true, true)))) as unknown as typeof fetch;
  await expect(patchSidebarFolder('f', { open: false })).rejects.toThrow('gone');
  await refreshSidebarFolders();
  expect(opened()).toEqual([true, true]);
});
