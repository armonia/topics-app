/**
 * What a parent says of its rows: every level, each thing once, and nothing that
 * is not a row (an empty new tab is not a page).
 *
 * @covers LAYOUT-47
 */
import { describe, expect, test } from 'bun:test';
import type { BoardTask } from '@/lib/board';
import { NEW_TAB_LABEL } from '@/lib/browserTabLabel';
import type { SidebarItem } from '@/lib/buildSidebarItems';
import { boardWorkCounts, cardsStanding } from '@/lib/boardTabCounts';
import { cardsBeyond, rowTotals } from './rowTotals';
import { openCardsByTopic } from './topicCards';
import { cardsSegment } from './useChatCounts';

const row = (id: string, type: SidebarItem['type'], over: Partial<SidebarItem> = {}): SidebarItem =>
  ({ id, type, name: id, icon: '', lastActivity: 0, notificationCount: 0, archived: false, ...over }) as SidebarItem;
const card = (id: string, projectId: string, status = 'todo') => ({ id, projectId, status, text: id }) as unknown as BoardTask;

const grandchild = row('grandchild', 'chat');
const mother = row('mother', 'chat', { subAgents: [row('child', 'chat', { subAgents: [grandchild] }), row('terminal:t', 'terminal')] });
const shop = row('project:shop', 'project', { children: [mother, row('quiet', 'chat'), row('browser:page', 'browser'), row('browser:new', 'browser', { name: NEW_TAB_LABEL })] });
const blog = row('project:blog', 'project', { children: [row('post', 'chat')] });

const cards: Record<string, BoardTask[]> = { mother: [card('a', 'shop'), card('b', 'elsewhere', 'review')], grandchild: [card('c', 'shop')], post: [card('d', 'blog')] };
const pages: Record<string, { contextId: string }[]> = { child: [{ contextId: 'p1' }, { contextId: 'p2' }], post: [{ contextId: 'p2' }] };
const facts = {
  isWorking: (item: SidebarItem) => ['mother', 'grandchild', 'post', 'project:shop'].includes(item.id),
  cardsOf: (id: string) => cards[id],
  pagesOf: (id: string) => pages[id],
};
const said = (items: SidebarItem[]) => { const t = rowTotals(items, facts); return { ...t, cards: t.cards.map((c) => c.id).sort() }; };

describe('the totals of a parent', () => {
  test('a project counts every level under it, and a page is a page', () => {
    expect(said(shop.children!)).toEqual({ working: 2, agents: 3, cards: ['a', 'b', 'c'], pages: 3 });
  });

  test('a chat counts itself and what is nested under it', () => {
    expect(said([mother])).toEqual({ working: 2, agents: 3, cards: ['a', 'b', 'c'], pages: 2 });
  });

  test('a folder counts its projects, each thing once', () => {
    expect(said([shop, blog, shop, grandchild])).toEqual({ working: 3, agents: 3, cards: ['a', 'b', 'c', 'd'], pages: 3 });
  });

  test('a card already counted by its board is not counted again', () => {
    const { cards: all } = rowTotals([shop], facts);
    expect(cardsBeyond(all, new Set(['shop']))).toEqual({ open: 1, waiting: 1, working: 0 });
    expect(cardsBeyond(all, new Set(['shop', 'elsewhere']))).toEqual({ open: 0, waiting: 0, working: 0 });
  });

  test('who waits and who works is the rule of the board: one that asks while its agent works is yours, one nobody is on does not work', () => {
    const asks = { ...card('asks', 'elsewhere', 'in_progress'), dispatchState: 'working', waitOnPerson: { reason: 'question' } } as unknown as BoardTask;
    const moved = card('moved', 'elsewhere', 'in_progress');
    const runs = { ...card('runs', 'elsewhere', 'in_progress'), dispatchState: 'working' } as unknown as BoardTask;
    expect(cardsBeyond([asks, moved, runs], new Set())).toEqual({ open: 3, waiting: 1, working: 1 });
  });

  test('a project is the sum of its chats plus the cards no chat opened, waiting and at work', () => {
    const of = (id: string, opener: string | null, over: object) => ({ ...card(id, 'shop'), openerTopicId: opener, ...over }) as unknown as BoardTask;
    const place = (section: string) => ({ status: 'review', reviewPlace: section === 'you' ? { section, reason: { key: 'k', vars: {} }, lands: true } : { section, at: { key: 'k' }, lands: true } });
    const tasks = [
      of('yours', 'mother', place('you')),
      // In review with its checks running, or on its way by itself: not the person's.
      of('checks', 'mother', { ...place('moving'), checksState: 'running' }),
      of('sorted', 'grandchild', place('moving')),
      of('asks', 'grandchild', { status: 'in_progress', dispatchState: 'working', waitOnPerson: { reason: 'question' } }),
      of('runs', 'grandchild', { status: 'in_progress', dispatchState: 'working' }),
      // Stopped on a question: the board counts it, so its chat shows it.
      of('parked', 'mother', { status: 'in_progress', dispatchState: 'failed', waitOnPerson: { reason: 'parked' } }),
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
