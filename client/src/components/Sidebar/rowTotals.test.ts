/**
 * What a parent says of its rows: every level, each thing once, and nothing that
 * is not a row (an empty new tab is not a page).
 *
 * @covers LAYOUT-47
 */
import { describe, expect, test } from 'bun:test';
import type { BoardTask } from '@/lib/board';
import { projectIdForPath } from '../../../../shared/board';
import type { AttentionSnapshot } from '../../../../shared/attention';
import { NEW_TAB_LABEL } from '@/lib/browserTabLabel';
import { buildSidebarItems, type SidebarItem } from '@/lib/buildSidebarItems';
import { foldMergedProjects } from '@/lib/sidebarProjectFamilies';
import type { TerminalSessionInfo, Topic } from '../../types';
import { climbFrom } from './questionPlaces';
import { boardWorkCounts, cardsStanding } from '@/lib/boardTabCounts';
import { openCardsByTopic } from './topicCards';
import { cardsSegment } from './useChatCounts';
import { allGoing, anyAsks, cardsBeyond, rowTotals, tierWith, unlistedAsking, wantingState, wantingWords, wantsOf, type RowFacts } from './rowTotals';

const row = (id: string, type: SidebarItem['type'], over: Partial<SidebarItem> = {}): SidebarItem =>
  ({ id, type, name: id, icon: '', lastActivity: 0, notificationCount: 0, archived: false, ...over }) as SidebarItem;
// A card in review comes with its question, as a real one that waits for the person does.
const card = (id: string, projectId: string, status = 'todo') =>
  ({ id, projectId, status, text: id, ...(status === 'review' ? { humanAsk: 'Is the new page right?', humanAskClass: 'decision', reviewAt: new Date().toISOString() } : {}) }) as unknown as BoardTask;

const grandchild = row('grandchild', 'chat');
const mother = row('mother', 'chat', { subAgents: [row('child', 'chat', { subAgents: [grandchild] }), row('terminal:t', 'terminal')] });
const shop = row('project:shop', 'project', { children: [mother, row('quiet', 'chat'), row('browser:page', 'browser'), row('browser:new', 'browser', { name: NEW_TAB_LABEL })] });
const blog = row('project:blog', 'project', { children: [row('post', 'chat')] });

const cards: Record<string, BoardTask[]> = { mother: [card('a', 'shop'), card('b', 'elsewhere', 'review')], grandchild: [card('c', 'shop')], post: [card('d', 'blog')] };
const pages: Record<string, { contextId: string }[]> = { child: [{ contextId: 'p1' }, { contextId: 'p2' }], post: [{ contextId: 'p2' }] };
const facts = {
  isWaiting: (item: SidebarItem) => item.id === 'still',
  isWorking: (item: SidebarItem) => ['mother', 'grandchild', 'post', 'project:shop'].includes(item.id),
  wantsOf: () => null,
  unlistedUnder: () => undefined,
  cardsOf: (id: string) => cards[id],
  pagesOf: (id: string) => pages[id],
};
const said = (items: SidebarItem[]) => { const t = rowTotals(items, facts); return { ...t, cards: t.cards.map((c) => c.id).sort() }; };

describe('the totals of a parent', () => {
  test('a project counts every level under it, and a page is a page', () => {
    expect(said(shop.children!)).toEqual({ working: 2, waiting: 0, wanting: [], agents: 3, cards: ['a', 'b', 'c'], pages: 3, pageIds: expect.any(Array) });
  });

  test('a chat counts itself and what is nested under it', () => {
    expect(said([mother])).toEqual({ working: 2, waiting: 0, wanting: [], agents: 3, cards: ['a', 'b', 'c'], pages: 2, pageIds: expect.any(Array) });
  });

  test('a folder counts its projects, each thing once', () => {
    expect(said([shop, blog, shop, grandchild])).toEqual({ working: 3, waiting: 0, wanting: [], agents: 3, cards: ['a', 'b', 'c', 'd'], pages: 3, pageIds: expect.any(Array) });
  });

  test('a card already counted by its board is not counted again', () => {
    const { cards: all } = rowTotals([shop], facts);
    expect(cardsBeyond(all, new Set(['shop']))).toEqual({ open: 1, waiting: 1, working: 0 });
    expect(cardsBeyond(all, new Set(['shop', 'elsewhere']))).toEqual({ open: 0, waiting: 0, working: 0 });
  });

  test('who waits and who works is the rule of the board: one that asks while its agent works is yours, one nobody is on does not work', () => {
    const asks = { ...card('asks', 'elsewhere', 'in_progress'), dispatchState: 'working', waitOnPerson: { reason: 'question', detail: 'Which of the two goes out?' } } as unknown as BoardTask;
    const moved = card('moved', 'elsewhere', 'in_progress');
    const runs = { ...card('runs', 'elsewhere', 'in_progress'), dispatchState: 'working' } as unknown as BoardTask;
    expect(cardsBeyond([asks, moved, runs], new Set())).toEqual({ open: 3, waiting: 1, working: 1 });
  });

  test('a project is the sum of its chats plus the cards no chat opened, waiting and at work', () => {
    const of = (id: string, opener: string | null, over: object) => ({ ...card(id, 'shop'), openerTopicId: opener, ...over }) as unknown as BoardTask;
    const place = (section: string) => ({ status: 'review', ...(section === 'you' ? { humanAsk: 'Is the new page right?', humanAskClass: 'visual' } : {}), reviewPlace: section === 'you' ? { section, reason: { key: 'k', vars: {} }, lands: true } : { section, at: { key: 'k' }, lands: true } });
    const tasks = [
      of('yours', 'mother', place('you')),
      // In review with its checks running, or on its way by itself: not the person's.
      of('checks', 'mother', { ...place('moving'), checksState: 'running' }),
      of('sorted', 'grandchild', place('moving')),
      of('asks', 'grandchild', { status: 'in_progress', dispatchState: 'working', waitOnPerson: { reason: 'question', detail: 'Which of the two goes out?' } }),
      of('runs', 'grandchild', { status: 'in_progress', dispatchState: 'working' }),
      // Stopped on a question: the board counts it, so its chat shows it.
      of('parked', 'mother', { status: 'in_progress', dispatchState: 'failed', waitOnPerson: { reason: 'parked', detail: 'Which of the two goes out?' } }),
      of('loose', null, place('you')),
      of('loose-runs', null, { status: 'in_progress', dispatchState: 'working' }),
    ];
    const byChat = openCardsByTopic(tasks);
    const chats = ['mother', 'grandchild'].map((id) => cardsStanding(byChat.get(id)!));
    expect(chats).toEqual([{ waiting: 2, working: 0 }, { waiting: 1, working: 1 }]);
    const loose = cardsStanding(tasks.filter((t) => !t.openerTopicId));
    const board = (kind: string) => boardWorkCounts(tasks, 'shop').find((c) => c.kind === kind)?.n ?? 0;
    expect(board('needsYou')).toBe(chats[0]!.waiting + chats[1]!.waiting + loose.waiting);
    expect(board('working')).toBe(chats[0]!.working + chats[1]!.working + loose.working);
    // The pill says that number, and is not lit for a card that waits on nobody.
    const tr = ((key: string, v?: { n: number }) => `${key} ${v?.n ?? ''}`) as unknown as Parameters<typeof cardsSegment>[0];
    expect(cardsSegment(tr, byChat.get('mother')!)).toMatchObject({ n: 3, urgent: true, label: 'rowState.cardsWait 2 · sidebar.cards.many 3' });
    expect(cardsSegment(tr, [tasks[1]!])).toMatchObject({ n: 1, urgent: false, working: false });
  });
});

/** A column as the app builds it: two projects, one merged into the other, mothers with nested chats, a terminal, a channel. */
const SHOP = '/work/shop', SITE = '/work/shop-site', BLOG = '/work/blog';
const topic = (id: string, projectPath: string, over: Partial<Topic> = {}) =>
  ({ id, name: id, sessionKey: `s:${id}`, archived: false, projectPath, updatedAt: new Date(0).toISOString(), ...over }) as unknown as Topic;
const lit = (id: string, state: string, over: Partial<AttentionSnapshot> = {}): [string, AttentionSnapshot] => [`topic:${id}`, {
  subject: `topic:${id}`, state, reason: state === 'needs-you' ? 'question' : null, outcome: state === 'finished' ? 'done' : null, detail: null, since: new Date(0).toISOString(),
  epoch: 1, seenEpoch: 0, lit: true, unread: 0, turnUnseen: true, lastTurnAt: null, background: [], ...over,
} as unknown as AttentionSnapshot];

const topics: Record<string, Topic> = Object.fromEntries([
  topic('asks', SHOP), topic('read', SHOP), topic('broken', SHOP), topic('calm', SHOP), topic('pinned-question', SHOP),
  topic('mum', SHOP), topic('kid', SHOP, { subagentOf: 's:mum' }), topic('grandkid', SHOP, { subagentOf: 's:kid' }), topic('quiet-kid', SHOP, { subagentOf: 's:mum' }),
  topic('gone', SHOP, { archived: true }), topic('hidden', SHOP), topic('page', SITE), topic('post', BLOG), topic('still', BLOG),
].map((t) => [t.id, t]));
const attention = new Map([
  lit('asks', 'needs-you'), lit('read', 'finished', { unread: 4 }), lit('broken', 'finished', { outcome: 'error' }), lit('kid', 'finished', { unread: 1 }), lit('grandkid', 'finished', { outcome: 'error' }),
  lit('gone', 'finished', { unread: 2 }), lit('page', 'finished', { unread: 1 }), lit('post', 'needs-you'),
]);
const questions = new Map([['asks', { open: 0, blocking: 1 }], ['pinned-question', { open: 3, blocking: 0 }], ['hidden', { open: 1, blocking: 0 }]]);
const panes = (path: string, ids: string[]) => ({ [path]: ids.map((id) => `chat:${id}`) });

function column(open: { mergedSite: boolean }) {
  const built = buildSidebarItems({
    topics, workspaceProjects: [SHOP, SITE, BLOG], terminalSessions: [] as TerminalSessionInfo[], browserContexts: [], showArchived: false, attention,
    openPanels: [SHOP, SITE, BLOG].map((p) => `project:${encodeURIComponent(p)}`),
    projectOpenPanes: { ...panes(SHOP, ['asks', 'read', 'broken', 'calm', 'pinned-question', 'mum']), ...panes(SITE, ['page']), ...panes(BLOG, ['post', 'still']) },
  });
  const parentOf = (path: string) => (open.mergedSite && path === SITE ? SHOP : undefined);
  const rows = open.mergedSite ? foldMergedProjects(built, new Map([[projectIdForPath(SITE), projectIdForPath(SHOP)]])) : built;
  const unlisted = unlistedAsking(rows, questions, climbFrom(topics, parentOf, () => undefined), (id) => id);
  const real: RowFacts = { isWorking: () => false, isWaiting: () => false, wantsOf: (i) => wantsOf(i, attention, questions), unlistedUnder: (id) => unlisted.get(id), cardsOf: () => undefined, pagesOf: () => undefined };
  return { rows, wanting: (items: readonly SidebarItem[]) => rowTotals(items, real).wanting, unlisted, real };
}

describe('how many rows have something for the person', () => {
  const count = (list: readonly unknown[]) => list.length;

  for (const mergedSite of [false, true]) test(`every parent is the sum of the rows under it${mergedSite ? ', a merged project included' : ''}`, () => {
    const { rows, wanting, unlisted, real } = column({ mergedSite });
    let parents = 0;
    const check = (item: SidebarItem) => {
      const under = [...(item.children ?? []), ...(item.subAgents ?? [])];
      const own = (item.type !== 'project' && real.wantsOf(item) ? 1 : 0) + (unlisted.get(item.id)?.length ?? 0);
      expect(count(wanting([item])), item.id).toBe(own + under.reduce((n, c) => n + count(wanting([c])), 0));
      if (under.length > 0) parents++;
      under.forEach(check);
    };
    rows.forEach(check);
    expect(parents).toBeGreaterThanOrEqual(4);
    // A folder that holds them all says their sum, and a row in two places is one.
    expect(count(wanting(rows))).toBe(rows.reduce((n, r) => n + count(wanting([r])), 0));
    expect(count(wanting([...rows, rows[0]!, ...(rows[0]!.children ?? [])]))).toBe(count(wanting(rows)));
  });

  test('a project says who, at any depth, and never an archived chat', () => {
    const { rows, wanting } = column({ mergedSite: true });
    const shopRow = rows.find((r) => r.id === `project:${SHOP}`)!;
    expect(wanting([shopRow]).map((r) => `${r.id} ${r.wants}`).sort()).toEqual(
      ['asks stopped', 'broken failed', 'grandkid failed', 'hidden asks', 'kid unread', 'page unread', 'pinned-question asks', 'read unread']);
    const mum = shopRow.children!.find((c) => c.id === 'mum')!;
    expect(wanting([mum]).map((r) => r.id)).toEqual(['kid', 'grandkid']);
  });

  test('a muted chat counts as its row does, a channel once while it has news and never once read', () => {
    const channel = (chat: string, unread: number) => ({ projectPath: SHOP, chat, service: 'discord', name: chat, last: 1, state: null, arrivals: [], down: false, why: null, unread, since: unread });
    const rows = buildSidebarItems({
      topics: { read: { ...topics.read!, muted: true } }, workspaceProjects: [SHOP], terminalSessions: [], browserContexts: [], showArchived: false, attention,
      openPanels: [`project:${encodeURIComponent(SHOP)}`], projectOpenPanes: panes(SHOP, ['read']), channels: new Map([[SHOP, [channel('news', 3), channel('caught-up', 0)]]]),
    });
    const facts: RowFacts = { isWorking: () => false, isWaiting: () => false, wantsOf: (i) => wantsOf(i, attention, new Map()), unlistedUnder: () => undefined, cardsOf: () => undefined, pagesOf: () => undefined };
    expect(rowTotals(rows, facts).wanting.map((r) => `${r.id} ${r.wants}`).sort()).toEqual(['channel:news unread', 'read unread']);
  });

  test('a channel that does not answer is an error of its project and of its folder, in number and in colour', () => {
    const channel = (chat: string, unread: number, down: boolean) => ({ projectPath: SHOP, chat, service: 'discord', name: chat, last: 1, state: null, arrivals: [], down, why: null, unread, since: unread });
    const rows = buildSidebarItems({
      topics: { read: topics.read!, post: topics.post! }, workspaceProjects: [SHOP, BLOG], terminalSessions: [], browserContexts: [], showArchived: false, attention,
      openPanels: [SHOP, BLOG].map((p) => `project:${encodeURIComponent(p)}`), projectOpenPanes: { ...panes(SHOP, ['read']), ...panes(BLOG, ['post']) },
      // Down with news in it too: one row, one thing.
      channels: new Map([[SHOP, [channel('mute', 0, true), channel('mute-with-news', 2, true), channel('fine', 0, false)]]]),
    });
    const facts: RowFacts = { isWorking: () => false, isWaiting: () => false, wantsOf: (i) => wantsOf(i, attention, new Map()), unlistedUnder: () => undefined, cardsOf: () => undefined, pagesOf: () => undefined };
    const of = (items: readonly SidebarItem[]) => rowTotals(items, facts).wanting;
    const shopRows = of(rows.filter((r) => r.id === `project:${SHOP}`));
    expect(shopRows.map((r) => `${r.id} ${r.wants}`).sort()).toEqual(['channel:mute failed', 'channel:mute-with-news failed', 'read unread']);
    expect([wantingState(shopRows), tierWith('done', shopRows), tierWith(null, shopRows)]).toEqual(['error', 'error', 'error']);
    // Who is stopped on the person comes first, on the folder that holds both; with no failure nothing changes.
    const both = of(rows);
    expect(both.length).toBe(4);
    expect([wantingState(both), tierWith('needs-you', both), tierWith('done', []), tierWith(null, [])]).toEqual(['needs-you', 'needs-you', 'done', null]);
  });

  test('its colour is the most urgent one, and its words say what it is made of', () => {
    const of = (...wants: ('stopped' | 'asks' | 'failed' | 'unread')[]) => wants.map((w, i) => ({ id: `${i}`, name: `row ${i}`, wants: w }));
    expect([of('unread', 'stopped', 'failed'), of('asks', 'failed'), of('asks', 'unread'), of('unread'), of()].map(wantingState)).toEqual(['needs-you', 'needs-you', 'needs-you', 'unread', 'still']);
    expect([of('unread', 'stopped'), of('asks'), of('asks', 'stopped'), of('failed')].map((r) => [anyAsks(r), allGoing(r)])).toEqual([[true, false], [true, true], [true, false], [false, false]]);
    const tr = (key: string, vars?: Record<string, string | number>) => (vars ? `${key}=${vars.n}` : key);
    expect(wantingWords(tr, of('stopped', 'asks', 'unread', 'unread', 'failed'))).toBe(
      'rowState.inside.ask.many=2, rowState.inside.unread.many=2, rowState.inside.failed.one: row 0 · row 1 · row 2 · row 3 · attention.project.more=1');
    expect(wantingWords(tr, [])).toBe('');
  });
});
