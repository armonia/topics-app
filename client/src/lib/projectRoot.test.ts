/**
 * A working folder (git worktree) is never a project, whichever source names
 * it: a chat, an open pane, a pin, a browser, a terminal, a deleted folder, a
 * registered project with no chats.
 *
 * @covers WORKTREE-STD-05
 */
import { describe, test, expect, beforeEach, afterAll } from 'bun:test';
import { buildProjectRootContext, resolveProjectFolder, resolveProjectRoot } from './projectRoot';
import { buildSidebarItems, type SidebarItem } from './buildSidebarItems';
import { mergeTabStates } from '../components/Layout/hooks/adoptWorktreeTabs';
import { createPaneId, projectPanesLocalKey } from '../state/pane/adapters';
import { projectChildSubjects } from '../state/attentionRollups';
import { setProjectRootSources } from '../state/projectRoots';
import type { Topic, TerminalSessionInfo } from '../types';

const APP = '/work/topics-app';
const WT = '/home/u/.topics/worktrees/topics/honest-parchment';
const TRACKER = '/work/arm-tracker';
const CAMERA = '/home/u/.topics/worktrees/arm-tracker/camera';
/** Deleted: no row, no git answer, only its path. */
const GONE = '/home/u/.topics/worktrees/arm-tracker/integrazione';

const projects = [
  { id: 'p1', path: APP, slug: 'topics' },
  { id: 'p2', path: TRACKER, slug: 'arm-tracker' },
];
const ctx = buildProjectRootContext({
  projects,
  worktrees: [{ absPath: WT, projectId: 'p1' }, { absPath: CAMERA, projectId: 'p2' }],
});

const topic = (id: string, projectPath: string): Topic => ({
  id, name: id, sessionKey: `topic:${id}`, projectPath, archived: false,
  createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z',
} as unknown as Topic);

const base = { topics: {} as Record<string, Topic>, showArchived: false, projectRoots: ctx };
const projectRows = (items: SidebarItem[]) => items.filter((i) => i.type === 'project').map((i) => i.projectPath).sort();
const paneOf = (path: string) => `project:${encodeURIComponent(path)}`;

const stored = new Map<string, string>();
const realStorage = (globalThis as { localStorage?: Storage }).localStorage;
globalThis.localStorage = {
  getItem: (k: string) => stored.get(k) ?? null,
  setItem: (k: string, v: string) => { stored.set(k, v); },
  removeItem: (k: string) => { stored.delete(k); },
  clear: () => stored.clear(),
} as Storage;
beforeEach(() => stored.clear());
afterAll(() => { globalThis.localStorage = realStorage as Storage; });

describe('resolveProjectRoot', () => {
  test('a row of the worktrees table places its folder, a subfolder included', () => {
    expect(resolveProjectRoot(WT, ctx)).toBe(APP);
    expect(resolveProjectFolder(`${WT}/client`, ctx)).toBe(`${APP}/client`);
  });
  test('a deleted folder is placed by the repository name in its path', () => {
    expect(resolveProjectRoot(GONE, ctx)).toBe(TRACKER);
  });
  test('a Claude Code worktree is placed by its path alone', () => {
    expect(resolveProjectRoot('/work/site/.claude/worktrees/x', { roots: {} })).toBe('/work/site');
  });
  test('the last root seen places a folder nothing names any more', () => {
    const remembered = { '/elsewhere/ui-app': '/work/practice-flows' };
    expect(resolveProjectRoot('/elsewhere/ui-app', buildProjectRootContext({ remembered }))).toBe('/work/practice-flows');
  });
  test('an ordinary project, or an ambiguous name, stays itself', () => {
    expect(resolveProjectRoot(APP, ctx)).toBe(APP);
    const two = buildProjectRootContext({ projects: [{ id: 'a', path: '/a/app' }, { id: 'b', path: '/b/app' }] });
    expect(resolveProjectRoot('/h/.topics/worktrees/app/x', two)).toBe('/h/.topics/worktrees/app/x');
  });
});

describe('sidebar: a worktree is never a project row', () => {
  test('open project pane', () => {
    const items = buildSidebarItems({ ...base, openPanels: [paneOf(WT)] });
    expect(projectRows(items)).toEqual([APP]);
  });

  test('the saved tabs of the worktree window stay listed under the project', () => {
    localStorage.setItem(projectPanesLocalKey(WT), JSON.stringify({ nonChatPanes: [{ id: 'browser:b1', title: 'Docs' }] }));
    const [row] = buildSidebarItems({ ...base, openPanels: [paneOf(WT)] });
    expect(row.children?.map((c) => c.id)).toEqual(['browser:b1']);
  });

  test('pinned project', () => {
    const items = buildSidebarItems({ ...base, pinnedIds: new Set([`project:${CAMERA}`]) });
    expect(projectRows(items)).toEqual([TRACKER]);
    expect(items[0].pinned).toBe(true);
  });

  test('pinned browser whose origin is a worktree', () => {
    const items = buildSidebarItems({
      ...base,
      pinnedIds: new Set(['browser:b1']),
      browserOriginById: new Map([['browser:b1', { projectPath: CAMERA, title: 'Cam', url: 'http://x.test' } as never]]),
    });
    expect(projectRows(items)).toEqual([TRACKER]);
    expect(items[0].children?.[0].worktreeFolder).toBe('camera');
  });

  test('a chat in a deleted folder, with the folder sign on its row', () => {
    const items = buildSidebarItems({ ...base, topics: { c: topic('c', GONE) }, openPanels: ['c'] , projectOpenPanes: { [TRACKER]: ['chat:c'] } });
    expect(projectRows(items)).toEqual([TRACKER]);
    expect(items[0].children?.[0].worktreeFolder).toBe('integrazione');
  });

  test('a terminal inside a worktree sits under the project', () => {
    const terminal = { id: 's1', name: 'sh', cwd: WT, createdAt: '2026-12-01T10:00:00.000Z', type: 'claude-code' } as TerminalSessionInfo;
    const items = buildSidebarItems({ ...base, workspaceProjects: [APP, WT], terminalSessions: [terminal], openPanels: [paneOf(APP), 'terminal:s1'] });
    expect(projectRows(items)).toEqual([APP]);
    expect(items[0].children?.[0].worktreeFolder).toBe('honest-parchment');
  });

  test('a registered project with no live chat still claims its worktrees', () => {
    const flows = buildProjectRootContext({
      projects: [{ id: 'p3', path: '/work/practice-flows', slug: 'practice-flows' }],
      worktrees: [{ absPath: '/w/practice-flows/ui-app', projectId: 'p3' }],
    });
    const items = buildSidebarItems({ ...base, projectRoots: flows, openPanels: [paneOf('/w/practice-flows/ui-app')] });
    expect(projectRows(items)).toEqual(['/work/practice-flows']);
  });
});

describe('a worktree registered as a project of its own (WORKTREE-STD-06)', () => {
  const CHILD = '/work/topics-app-wt';
  const family = (child: { parentId?: string | null; mergeMode?: 'accorpa' | 'separa'; archived?: boolean }) => buildProjectRootContext({
    projects: [{ id: 'p1', path: APP, slug: 'topics-app' }, { id: 'kid', path: CHILD, slug: 'topics-app-wt', ...child }],
    serverRoots: { [CHILD]: APP },
    remembered: { [CHILD]: APP },
  });

  test('keeps its row until somebody merges it, and again once separated', () => {
    for (const child of [{}, { parentId: 'p1', mergeMode: 'separa' as const }]) {
      const ctx = family(child);
      expect(resolveProjectRoot(CHILD, ctx)).toBe(CHILD);
      expect(resolveProjectFolder(`${CHILD}/src`, ctx)).toBe(`${CHILD}/src`);
    }
  });

  test('merged or archived, it is a folder of its parent', () => {
    expect(resolveProjectRoot(CHILD, family({ parentId: 'p1', mergeMode: 'accorpa' }))).toBe(APP);
    expect(resolveProjectRoot(CHILD, family({ archived: true }))).toBe(APP);
  });
});

describe('the rest of the interface asks the same question', () => {
  test('opening a worktree opens its project window, and its chats light the project', () => {
    setProjectRootSources({ projects, worktrees: [{ id: 'w', absPath: WT, projectId: 'p1' }] as never });
    try {
      expect(createPaneId('project', WT)).toBe(paneOf(APP));
      expect(projectChildSubjects(APP, { c: topic('c', WT) }, []).map((c) => c.id)).toEqual(['c']);
    } finally {
      localStorage.clear();
      setProjectRootSources({});
    }
  });

  test('moving the tabs of a worktree window loses none and doubles none', () => {
    const merged = mergeTabStates(
      { nonChatPanes: [{ id: 'browser:a' } as never], openChatTopicIds: ['1'], activeChatTopicId: '1' },
      { nonChatPanes: [{ id: 'browser:a' } as never, { id: 'browser:b' } as never], openChatTopicIds: ['1', '2'] },
    );
    expect(merged.nonChatPanes.map((p) => p.id)).toEqual(['browser:a', 'browser:b']);
    expect(merged.openChatTopicIds).toEqual(['1', '2']);
    expect(merged.activeChatTopicId).toBe('1');
  });
});
