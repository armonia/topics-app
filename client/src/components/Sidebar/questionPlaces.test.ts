/**
 * Every open question is seen exactly once, on the drawn row nearest to its
 * chat, whatever is folded, merged, nested or pinned.
 * @covers OPENQ-11
 */
import { describe, expect, test } from 'bun:test';
import { groupSidebarItemsByState, type SidebarItem } from '../../lib/buildSidebarItems';
import { foldMergedProjects } from '../../lib/sidebarProjectFamilies';
import { projectIdForPath } from '../../../../shared/board';
import type { AttentionSnapshot } from '../../../../shared/attention';
import type { Topic } from '../../types';
import { numberBeyondQuestions, rowsWithSomething } from './rowNumbers';
import { boxOf, climbFrom, placeQuestions, rowOf, sectionKeyOf, spaceKey, tileKey, tileOf, type ColumnRow, type ColumnState, folderOf as filedIn } from './questionPlaces';

const DAD = '/dad', KID = '/kid';
const topic = (id: string, projectPath: string, adoptedBy?: string) => ({ id, name: id, sessionKey: `s:${id}`, archived: false, projectPath, adoptedBy }) as unknown as Topic;
const chat = (id: string, projectPath: string, subAgents?: SidebarItem[], lit = 0): SidebarItem =>
  ({ id, type: 'chat', name: id, icon: '', lastActivity: 0, notificationCount: lit, archived: false, projectPath, topic: topic(id, projectPath), ...(subAgents ? { subAgents } : {}) });
const project = (path: string, children: SidebarItem[], notificationCount = 0): SidebarItem =>
  ({ id: `project:${path}`, type: 'project', name: path, icon: 'folder', lastActivity: 0, notificationCount, archived: false, projectPath: path, children });

const merged = new Map([[projectIdForPath(KID), projectIdForPath(DAD)]]);
const stopped = (id: string): [string, AttentionSnapshot] => [`topic:${id}`, {
  subject: `topic:${id}`, state: 'needs-you', reason: 'question', outcome: null, detail: null, since: '', epoch: 1, seenEpoch: 0,
  lit: true, unread: 0, turnUnseen: false, lastTurnAt: null, background: [],
}];
const state = (open: Iterable<string>, front?: string): ColumnState => {
  const set = new Set(open);
  const has = (i: SidebarItem) => set.has(i.id);
  return { isOpen: has, isProjectOpen: has, isTileOpen: (i) => set.has(tileKey(i.id)), frontChatOf: () => front };
};
const drawnKeys = (rows: readonly ColumnRow[]): string[] => rows.flatMap((r) => [...(r.key ? [r.key] : []), ...drawnKeys(r.shown)]);

describe('the three cases of the review of 24/12', () => {
  test('merged project, parent folded: the parent says the question of the child', () => {
    const items = foldMergedProjects([project(DAD, [chat('mother', DAD)]), project(KID, [chat('inKid', KID)])], merged);
    const topics = { mother: topic('mother', DAD), inKid: topic('inKid', KID) };
    expect([...placeQuestions(items.map((i) => rowOf(i, state([]))), ['inKid'], climbFrom(topics, () => undefined, () => undefined))]).toEqual([[`project:${DAD}`, ['inKid']]]);
    // Its tab closed, no row at all: the climb goes through the merge.
    const bare = [rowOf(project(DAD, [chat('mother', DAD)]), state([`project:${DAD}`]))];
    expect([...placeQuestions(bare, ['inKid'], climbFrom(topics, (p) => (p === KID ? DAD : undefined), () => undefined))]).toEqual([[`project:${DAD}`, ['inKid']]]);
  });

  test('nested chat, project open, children folded: the mother says it; open, the child does', () => {
    const items = [project(DAD, [chat('mother', DAD, [chat('nested', DAD)])])];
    const topics = { mother: topic('mother', DAD), nested: topic('nested', DAD, 's:mother') };
    const climb = climbFrom(topics, () => undefined, () => undefined);
    const at = (open: string[]) => [...placeQuestions(items.map((i) => rowOf(i, state(open))), ['nested'], climb)];
    expect(at([`project:${DAD}`])).toEqual([['mother', ['nested']]]);
    expect(at([`project:${DAD}`, 'mother'])).toEqual([['nested', ['nested']]]);
  });

  test('by state, a question that stops the agent leaves the numbers of its section and of its project', () => {
    const items = [project(DAD, [chat('mother', DAD, undefined, 1), chat('other', DAD, undefined, 1)], 2)];
    const by = groupSidebarItemsByState(items, new Map([stopped('mother')]));
    const questions = new Map([['mother', { open: 0, blocking: 1 }]]);
    expect(by['needs-you'].map((i) => numberBeyondQuestions(i, questions).count)).toEqual([0]);
    expect(by.rest.map((i) => numberBeyondQuestions(i, questions).count)).toEqual([1]);
  });
});

describe('a project inside a folder keeps its row', () => {
  const kid = projectIdForPath(KID);
  const folderOf = (kidLit: number) => foldMergedProjects(
    [project(DAD, [chat('mother', DAD)]), project(KID, [chat('inKid', KID, undefined, kidLit), chat('news', KID, undefined, 1)], kidLit + 1)],
    merged, { isFolderMember: (id) => id === kid },
  );
  const topics = { mother: topic('mother', DAD), inKid: topic('inKid', KID) };

  test('its question goes from the folder to its row to its chat as they open', () => {
    const at = (open: string[]) => [...placeQuestions(folderOf(1).map((i) => rowOf(i, state(open))), ['inKid'], climbFrom(topics, () => DAD, () => undefined))];
    expect(at([])).toEqual([[`project:${DAD}`, ['inKid']]]);
    expect(at([`project:${DAD}`])).toEqual([[`project:${KID}`, ['inKid']]]);
    expect(at([`project:${DAD}`, `project:${KID}`])).toEqual([['inKid', ['inKid']]]);
  });

  test("the folder's number leaves out the question its chip counts", () => {
    const questions = new Map([['inKid', { open: 0, blocking: 1 }]]);
    const [folder] = folderOf(1);
    expect(folder!.notificationCount).toBe(2);
    const { count, children } = numberBeyondQuestions(folder!, questions);
    expect(count).toBe(1);
    expect(children.find((c) => c.type === 'project')!.notificationCount).toBe(1);
  });
});

test('an open project counts every row that has something, a question no news lit included', () => {
  const item = project(DAD, [chat('stopped', DAD, undefined, 1), chat('asks', DAD), chat('mother', DAD, [chat('child', DAD)]), chat('calm', DAD)], 1);
  const questions = new Map([['stopped', { open: 1, blocking: 1 }], ['asks', { open: 1, blocking: 0 }], ['child', { open: 1, blocking: 0 }]]);
  expect(rowsWithSomething(item, questions).count).toBe(3);
  expect(rowsWithSomething(item, new Map()).count).toBe(1);
});

test('a folded project does not repeat the chat it keeps in sight', () => {
  const items = [project(DAD, [chat('front', DAD), chat('back', DAD)])];
  const topics = { front: topic('front', DAD), back: topic('back', DAD) };
  expect([...placeQuestions(items.map((i) => rowOf(i, state([], 'front'))), ['front', 'back'], climbFrom(topics, () => undefined, () => undefined))])
    .toEqual([['front', ['front']], [`project:${DAD}`, ['back']]]);
});

test('every question once, in every combination', () => {
  // mother > nested > deep in the parent; inKid in the merged project; two chats with no row, their tabs closed.
  const asking = ['mother', 'nested', 'deep', 'inKid', 'closed', 'closedKid'];
  const topics = {
    mother: topic('mother', DAD), nested: topic('nested', DAD, 's:mother'), deep: topic('deep', DAD, 's:nested'),
    inKid: topic('inKid', KID), closed: topic('closed', DAD), closedKid: topic('closedKid', KID),
  };
  const levels = [`project:${DAD}`, `project:${KID}`, 'mother', 'nested', tileKey(`project:${DAD}`), 'box'];
  let seen = 0;
  for (const isMerged of [false, true]) for (const isNested of [false, true]) for (const pinned of ['none', 'project', 'chat']) for (const view of ['project', 'state', 'group'] as const) for (const front of [undefined, 'mother']) for (let mask = 0; mask < 1 << levels.length; mask++) {
    const open = levels.filter((_, i) => mask & (1 << i));
    const st = state(open, front);
    const inDad = isNested ? [chat('mother', DAD, [chat('nested', DAD, [chat('deep', DAD)])])] : [chat('mother', DAD), chat('nested', DAD), chat('deep', DAD)];
    const base = [project(DAD, inDad), project(KID, [chat('inKid', KID)])];
    const items = isMerged ? foldMergedProjects(base, merged) : base;
    const tiles = pinned === 'project' ? items.slice(0, 1) : pinned === 'chat' ? inDad.slice(0, 1) : [];
    const list = pinned === 'project' ? items.slice(1) : items;
    const boxOpen = open.includes('box');
    const listed = (of: readonly SidebarItem[]) => of.map((i) => rowOf(i, st));
    const groups = groupSidebarItemsByState(list, new Map([stopped('mother')]));
    const rows = [
      ...(view === 'project' ? listed(list)
        : view === 'group' ? [boxOf(spaceKey('g'), boxOpen, listed(list))]
          : (['needs-you', 'rest'] as const).map((k) => boxOf(sectionKeyOf(k), boxOpen, listed(groups[k])))),
      ...tiles.map((i) => tileOf(i, st)),
    ];
    const places = placeQuestions(rows, asking, climbFrom(topics, (p) => (isMerged && p === KID ? DAD : undefined), () => undefined));
    const drawn = drawnKeys(rows);
    // Once each; a pinned chat whose row is drawn too is the one with two places, both its own.
    const said = [...places.values()].flat().sort();
    const twice = pinned === 'chat' && drawn.includes(inDad[0]!.id) ? [inDad[0]!.id] : [];
    if (JSON.stringify(said) !== JSON.stringify([...asking, ...twice].sort())) throw new Error(JSON.stringify({ isMerged, isNested, pinned, view, front, open, places: [...places] }));
    for (const [key, chats] of places) {
      expect(drawn).toContain(key);
      // Nobody speaks for a chat whose own row is drawn.
      for (const id of chats) if (drawn.includes(id)) expect([id, tileKey(id)]).toContain(key);
    }
    seen += 1;
  }
  expect(seen).toBe(2 * 2 * 3 * 3 * 2 * 64);
});

test('a chat filed in a folder of the person asks from its own row while the folder is open, and from the folder alone while it is shut', () => {
  const items = [project(DAD, [chat('asks', DAD)]), chat('loose', '')];
  const topics = { asks: topic('asks', DAD) };
  const filed = (open: boolean, innerOpen: boolean) => {
    const folder = (id: string, isOpen: boolean) => ({ id, name: id, color: null, icon: null, parentId: null, open: isOpen, position: 0 });
    const inner = { folder: folder('in', innerOpen), depth: 2, entries: [{ item: items[0]! }], items: [items[0]!] };
    return { folder: folder('out', open), depth: 1, entries: [{ folder: inner }, { item: items[1]! }], items };
  };
  const st = state([`project:${DAD}`]);
  const at = (open: boolean, innerOpen: boolean, searching = false) =>
    [...placeQuestions([filedIn(filed(open, innerOpen), searching, (i) => rowOf(i, st))], ['asks', 'loose'], climbFrom(topics, () => undefined, () => undefined))];
  expect(at(true, true)).toEqual([['asks', ['asks']], ['loose', ['loose']]]);
  // Shut, a folder counts its chats by itself: no row below it is drawn, and none above answers for them.
  expect(at(true, false)).toEqual([['loose', ['loose']]]);
  expect(at(false, true)).toEqual([]);
  // A search opens every folder it keeps.
  expect(at(false, false, true)).toEqual([['asks', ['asks']], ['loose', ['loose']]]);
});
