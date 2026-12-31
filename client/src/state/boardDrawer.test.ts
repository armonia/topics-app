/**
 * @covers NAV-TRAIL-01
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { askForCard, boardOf, cardTitle, forgetBoard, GLOBAL_BOARD, openCardOf, publishCard, takeAsked } from './boardDrawer';

const before = globalThis.window;
afterEach(() => { forgetBoard(GLOBAL_BOARD); (globalThis as { window?: unknown }).window = before; });

describe('the card a board has open', () => {
  test('which tab shows which board', () => {
    expect(boardOf(GLOBAL_BOARD)).toBe(GLOBAL_BOARD);
    expect(boardOf('project:%2Fwork%2Fx', 'kanban:%2Fwork%2Fx')).toBe('/work/x');
    expect(boardOf('project:%2Fwork%2Fx', 'chat:1')).toBeNull();
    expect(boardOf('a-chat')).toBeNull();
  });
  test('published by the board, with its name', () => {
    publishCard('/work/x', 'c1', 'Set up staging');
    expect(openCardOf('/work/x')).toBe('c1');
    expect(cardTitle('c1')).toBe('Set up staging');
    publishCard('/work/x', null);
    expect(openCardOf('/work/x')).toBeUndefined();
  });
  test('a board not drawn yet is read from the address it will open on; one drawn answers for itself', () => {
    (globalThis as { window?: unknown }).window = { location: { pathname: '/task/33333333-3333-4333-8333-333333333333', search: '' } };
    expect(openCardOf(GLOBAL_BOARD)).toBe('33333333-3333-4333-8333-333333333333');
    publishCard(GLOBAL_BOARD, null);
    expect(openCardOf(GLOBAL_BOARD)).toBeUndefined();
  });
  test('a request waits for its board, and is answered once', () => {
    askForCard('/work/x', 'c2');
    expect(takeAsked(GLOBAL_BOARD)).toBeUndefined();
    expect(takeAsked('/work/x')).toEqual({ card: 'c2' });
    expect(takeAsked('/work/x')).toBeUndefined();
    askForCard('/work/x', null);
    expect(takeAsked('/work/x')).toEqual({ card: null });
  });
});
