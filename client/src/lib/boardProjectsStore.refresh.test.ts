import { describe, test, expect, afterAll, beforeAll, beforeEach } from 'bun:test';
import { projectIdForPath } from '../../../shared/board';
import { familyLinks, mergedParentMap } from '../../../shared/project-family';
import { boardApi, type BoardFamilyLink, type BoardProjectRef } from './board';
import type { SidebarItem } from './buildSidebarItems';
import { foldMergedProjects } from './sidebarProjectFamilies';
import { dispatchFrame } from './wsFrameBus';

/**
 * THE INDEX FOLLOWS THE PROJECT FRAMES, in a page that stays open.
 *
 * A folder created elsewhere reaches this page as frames. Its family links are
 * useless without the folder's own entry: `foldMergedProjects` needs the
 * parent's path, and with an index read once the children stayed on the first
 * level until a reload.
 *
 * One store instance for the whole file: it arms its frame subscription for
 * good, so a second instance would answer the same frames and double the reads.
 *
 * @covers TOPIC-FOLDER-01
 */
type Answer = Awaited<ReturnType<typeof boardApi.projects>>;

const FOLDER = '/w/games';
const KID = '/w/chess';
const ref = (path: string, name = path.slice(3)): BoardProjectRef => ({ projectId: projectIdForPath(path), name, path });
/** The links as the server builds them, from the rows of the two projects. */
const links = familyLinks([
  { id: 'row-folder', path: FOLDER, parentId: null, mergeMode: 'accorpa' },
  { id: 'row-kid', path: KID, parentId: 'row-folder', mergeMode: 'accorpa' },
]).map((l) => ({ ...l, linkedCheckout: false }));
const answer = (projects: BoardProjectRef[], families: BoardFamilyLink[] = []): Answer => ({ projects, families, newProjectDir: null });

const realProjects = boardApi.projects;
let store: typeof import('./boardProjectsStore');
let unsubscribe = () => {};
let reads = 0;
let respond: () => Promise<Answer>;

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const names = () => store.getBoardProjects()?.map((p) => p.name);
const serve = (next: Answer) => { respond = async () => structuredClone(next); };

beforeAll(async () => {
  // Store instances left by other test files answer the same frames: parked on a
  // read that never ends, they stop counting here.
  boardApi.projects = () => new Promise<Answer>(() => {});
  dispatchFrame({ type: 'project:updated' });
  boardApi.projects = (() => { reads++; return respond(); }) as typeof boardApi.projects;
  serve(answer([ref(KID)]));
  store = await import(`./boardProjectsStore?refresh=${Math.random()}`) as typeof import('./boardProjectsStore');
  unsubscribe = store.subscribeBoardProjects(() => {});
  await settle();
});
afterAll(() => { unsubscribe(); boardApi.projects = realProjects; });

/** Every case starts from the same index: the child alone, no folder. */
beforeEach(async () => {
  serve(answer([ref(KID)]));
  await store.refreshBoardFamilies();
  reads = 0;
});

describe('the index after a project frame', () => {
  test('a folder created elsewhere enters the index and the sidebar draws it with its project inside', async () => {
    expect(names()).toEqual(['chess']);
    const next = answer([ref(FOLDER), ref(KID)], links);
    serve(next);
    dispatchFrame({ type: 'project:updated' });
    await settle();
    expect(names()).toEqual(['chess', 'games']);

    const pathByBoard = new Map(store.getBoardProjects()!.map((p) => [p.projectId, p.path]));
    const chat: SidebarItem = { id: 'c1', type: 'chat', name: 'c1', icon: '', lastActivity: 5, notificationCount: 0, archived: false };
    const row: SidebarItem = { ...chat, id: `project:${KID}`, type: 'project', name: 'chess', projectPath: KID, children: [chat] };
    const rows = foldMergedProjects([row], mergedParentMap(next.families!), { pathOfBoard: (id) => pathByBoard.get(id), isFolderMember: () => true });
    expect(rows.map((r) => r.projectPath)).toEqual([FOLDER]);
    expect(rows[0]!.children!.map((r) => r.projectPath)).toEqual([KID]);
  });

  test('`project:new` re-reads the index', async () => {
    serve(answer([ref(FOLDER), ref(KID)]));
    dispatchFrame({ type: 'project:new' });
    await settle();
    expect(reads).toBe(1);
    expect(names()).toEqual(['chess', 'games']);
  });

  test('frames during a read cause exactly one more, and the last answer wins', async () => {
    const waiting: ((a: Answer) => void)[] = [];
    respond = () => new Promise<Answer>((resolve) => { waiting.push(resolve); });
    for (let i = 0; i < 4; i++) dispatchFrame({ type: 'project:updated' });
    expect(reads).toBe(1);
    waiting[0]!(answer([ref(KID, 'stale')]));
    await settle();
    expect(reads).toBe(2);
    waiting[1]!(answer([ref(KID, 'latest')]));
    await settle();
    expect(reads).toBe(2);
    expect(names()).toEqual(['latest']);
  });

  test('a renamed project changes name in the index', async () => {
    serve(answer([ref(KID, 'Chess club')]));
    dispatchFrame({ type: 'project:updated' });
    await settle();
    expect(names()).toEqual(['Chess club']);
  });

  test('a project added here while a read is in flight survives that older answer', async () => {
    let resolveRead: (a: Answer) => void = () => {};
    respond = () => new Promise<Answer>((resolve) => { resolveRead = resolve; });
    dispatchFrame({ type: 'project:updated' });
    store.addBoardProject(ref(FOLDER));
    resolveRead(answer([ref(KID)]));
    await settle();
    expect(names()).toEqual(['chess', 'games']);
  });

  test('an identical answer keeps the same array', async () => {
    const before = store.getBoardProjects();
    dispatchFrame({ type: 'project:updated' });
    await settle();
    expect(reads).toBe(1);
    expect(store.getBoardProjects()).toBe(before);
  });

  test('a failed read leaves the index as it was', async () => {
    const before = store.getBoardProjects();
    respond = async () => { throw new Error('server down'); };
    dispatchFrame({ type: 'project:updated' });
    await settle();
    expect(reads).toBe(1);
    expect(store.getBoardProjects()).toBe(before);
  });
});

describe('a frame during the first load', () => {
  test('is not lost: the index is read once more', async () => {
    const waiting: ((a: Answer) => void)[] = [];
    respond = () => new Promise<Answer>((resolve) => { waiting.push(resolve); });
    const fresh = await import(`./boardProjectsStore?first=${Math.random()}`) as typeof import('./boardProjectsStore');
    const stop = fresh.subscribeBoardProjects(() => {});
    dispatchFrame({ type: 'project:new' });
    waiting.forEach((resolve) => resolve(answer([ref(KID)])));
    await settle();
    waiting.forEach((resolve) => resolve(answer([ref(FOLDER), ref(KID)])));
    await settle();
    expect(fresh.getBoardProjects()?.map((p) => p.name)).toEqual(['chess', 'games']);
    stop();
  });
});
