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
import { cardsBeyond, rowTotals } from './rowTotals';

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
});
