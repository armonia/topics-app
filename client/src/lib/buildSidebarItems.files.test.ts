/**
 * The files and process logs open in the tabs of a project, as rows of the
 * column.
 *
 * @covers SIDEBAR-FILE-01
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createPaneId, projectPanesLocalKey } from '../state/pane/adapters';
import type { Pane } from '../types';
import { buildSidebarItems, filterSidebarItems, type SidebarItem } from './buildSidebarItems';
import { registerProjectPanes } from './projectPanes';

const had = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
const store = new Map<string, string>();
beforeEach(() => {
  store.clear();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, writable: true,
    value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) },
  });
});
let stop = () => {};
afterEach(() => { stop(); stop = () => {}; });
afterAll(() => {
  if (had) Object.defineProperty(globalThis, 'localStorage', had);
  else delete (globalThis as { localStorage?: unknown }).localStorage;
});

const SITE = '/work/site';
const PAGE: Pane = { id: 'browser:b1', type: 'browser', title: 'Docs', preview: false };
const NOTES: Pane = { id: 'file:1', type: 'file', title: 'notes.md', filePath: `${SITE}/notes.md`, preview: false };
const LOG: Pane = { id: 'process-log:42', type: 'process-log', title: 'dev:client', preview: false };
const DIFF: Pane = { id: 'diff:notes.md', type: 'file', title: 'notes.md (diff)', filePath: `${SITE}/notes.md`, diff: true, preview: true };

const save = (panes: Pane[], folder = SITE) => localStorage.setItem(projectPanesLocalKey(folder), JSON.stringify({ nonChatPanes: panes }));
const base = { topics: {}, workspaceProjects: [SITE], showArchived: false };
const build = (extra: Partial<Parameters<typeof buildSidebarItems>[0]> = {}): SidebarItem[] =>
  buildSidebarItems({ ...base, openPanels: [createPaneId('project', SITE)], ...extra });
const rows = (items: SidebarItem[]) => (items[0]?.children ?? []).map((c) => [c.id, c.type, c.name]);

/** @covers SIDEBAR-PAGE-01 */
test('the row of a page says which folder has it and its address, with nothing but the saved tabs', () => {
  const url = 'https://docs.example.com/start';
  save([{ ...PAGE, url }]);
  const row = () => build({ browserContexts: [] })[0]!.children!.find((c) => c.id === PAGE.id)!;
  expect(row().browser).toMatchObject({ id: 'b1', folder: SITE, url });
  // The server has a context it has not followed yet: the address is still the saved one.
  const known = build({ browserContexts: [{ id: 'b1', url: 'about:blank', title: '', lastActivity: 1 }] })[0]!.children!;
  expect(known.find((c) => c.id === PAGE.id)!.browser).toMatchObject({ folder: SITE, url });
});

describe('a file open in a project has a row under it', () => {
  test('with the name of its tab, and a process log like it, after the pages', () => {
    save([NOTES, LOG, PAGE]);
    expect(rows(build())).toEqual([['browser:b1', 'browser', 'Docs'], ['file:1', 'file', 'notes.md'], ['process-log:42', 'file', 'dev:client']]);
  });

  test('the same file is one row, however many tabs show it', () => {
    save([DIFF, NOTES, { ...NOTES, id: 'file:2' }]);
    const [row] = build()[0]!.children!;
    expect(rows(build())).toEqual([['file:1', 'file', 'notes.md']]);
    expect(row!.file!.paneIds).toEqual(['file:1', 'diff:notes.md', 'file:2']);
  });

  test('a diff alone is called what its tab is called', () => {
    save([DIFF]);
    expect(rows(build())).toEqual([['diff:notes.md', 'file', 'notes.md (diff)']]);
  });

  test('a mounted window answers for itself: a tab gone from it has no row', () => {
    save([NOTES, LOG]);
    stop = registerProjectPanes(SITE, () => [LOG]);
    expect(rows(build()).filter(([, type]) => type === 'file')).toEqual([['process-log:42', 'file', 'dev:client']]);
  });

  test('a file in another window keeps the one row it has there (WINDOW-06)', () => {
    save([NOTES]);
    const items = build({ openPanels: [createPaneId('project', SITE), NOTES.id], projectOpenPanes: { [SITE]: [NOTES.id] } });
    expect(rows(items)).toEqual([['file:1', 'utility', 'File']]);
  });

  test('the files of a worktree sit under its project, and say which window has them', () => {
    const tree = '/work/site-copy';
    save([NOTES], tree);
    const items = build({ openPanels: [createPaneId('project', tree)], worktreeRoots: { [tree]: SITE } });
    expect(items[0]!.children![0]!.file!.folder).toBe(tree);
  });

  test('a saved file does not bring back a project left long ago', () => {
    save([NOTES]);
    expect(build({ openPanels: [] })).toEqual([]);
  });

  test('a closed project that keeps its row shows them', () => {
    save([NOTES]);
    const id = createPaneId('project', SITE);
    const closedRecords = [{ id, closedAt: 1, pane: { id, type: 'project', title: 'site', projectPath: SITE }, groupId: 'g', groupIndex: 0, level: 'app' }] as never;
    expect(rows(build({ openPanels: [], closedRecords }))).toEqual([['file:1', 'file', 'notes.md']]);
  });

  test('they are found by name', () => {
    save([NOTES, LOG]);
    expect(rows(filterSidebarItems(build(), 'notes'))).toEqual([['file:1', 'file', 'notes.md']]);
  });
});
