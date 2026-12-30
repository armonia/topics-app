/**
 * The geometry of a card that grows from a square to a card and back.
 *
 * @covers KANBAN-108
 */
import { describe, expect, test } from 'bun:test';
import { along, anchorScroll, between, frameOf, HOP_TRAVEL, hopPath, onScreen, seedOf, windowOf, type Box } from './zoomFlight';

const box = (left: number, top: number, width: number, height: number): Box => ({ left, top, width, height });
const clip = box(0, 100, 300, 500);

test('what is cut by its column is not on the screen', () => {
  expect(onScreen({ box: box(10, 4000, 280, 80), clip })).toBe(false);
  expect(onScreen({ box: box(10, 120, 280, 80), clip })).toBe(true);
});

test('rows that leave past the bottom never pile up on the edge', () => {
  // Thirty titles become compact cards three times as tall: most of them end below the column.
  const titles = Array.from({ length: 30 }, (_, i) => box(10, 100 + i * 34, 280, 30));
  const cards = Array.from({ length: 30 }, (_, i) => box(10, 100 + i * 118, 280, 110));
  for (const [from, to] of [[titles, cards], [cards, titles]] as const) {
    for (let t = 0; t <= 1; t += 0.05) {
      const rows = from.map((f, i) => between(f, to[i]!, t));
      for (let i = 1; i < rows.length; i++) expect(rows[i]!.top).toBeGreaterThanOrEqual(rows[i - 1]!.top + rows[i - 1]!.height);
    }
  }
});

test('the big form is moved onto the small one and cut to it, and is whole on arrival', () => {
  const card = box(200, 300, 280, 180);
  expect(frameOf(card, box(20, 40, 12, 12), 3)).toEqual({ transform: 'translate(-180px, -260px)', clipPath: 'inset(0px 268px 168px 0px round 3px)' });
  expect(frameOf(card, card, 8)).toEqual({ transform: 'translate(0px, 0px)', clipPath: 'inset(0px 0px 0px 0px round 8px)' });
});

test('a card half under its column head lands cut as the real one is', () => {
  expect(frameOf(box(10, 60, 280, 100), box(10, 60, 280, 100), 8, clip).clipPath).toBe('inset(40px 0px 0px 0px round 8px)');
});

test('a flight interrupted halfway starts again from where it is', () => {
  expect(between(box(0, 0, 10, 10), box(100, 200, 210, 110), 0.5)).toEqual(box(50, 100, 110, 60));
  expect(between(box(0, 0, 10, 10), box(100, 200, 210, 110), 1)).toEqual(box(100, 200, 210, 110));
});

describe('a change of container', () => {
  const tile = Array.from({ length: 40 }, (_, i) => box(20 + (i % 10) * 16, 60 + Math.floor(i / 10) * 16, 13, 13));
  const rows = Array.from({ length: 40 }, (_, i) => box(300 + (i % 4) * 260, 110 + Math.floor(i / 4) * 34, 250, 30));
  test('only squares travel, and a card is wider than its square only once it is home', () => {
    const [, lands] = HOP_TRAVEL.open;
    for (let t = 0; t <= lands; t += 0.05) for (const [i, row] of rows.entries()) expect(along(hopPath('open', tile[i]!, seedOf(row)), t).width).toBeLessThanOrEqual(13);
    expect(along(hopPath('open', tile[7]!, seedOf(rows[7]!)), lands)).toEqual(seedOf(rows[7]!));
    expect(along(hopPath('open', tile[7]!, seedOf(rows[7]!)), 1)).toEqual(seedOf(rows[7]!));
  });
  test('going back the square waits for its card to close', () => {
    const [leaves] = HOP_TRAVEL.close;
    expect(along(hopPath('close', seedOf(rows[3]!), tile[3]!), leaves / 2)).toEqual(seedOf(rows[3]!));
    expect(along(hopPath('close', seedOf(rows[3]!), tile[3]!), 1)).toEqual(tile[3]!);
  });
  test('the card opens in its own place, from its square', () => {
    const row = rows[0]!;
    expect(windowOf(row, seedOf(row), 0)).toBe('inset(10px 231px 10px 9px round 0px)');
    expect(windowOf(row, row, 6)).toBe('inset(0px 0px 0px 0px round 6px)');
  });
});

describe('the anchor', () => {
  test('scrolls by the difference', () => {
    expect(anchorScroll({ was: 200, now: 520, scrollTop: 40, maxScroll: 900 })).toEqual({ scrollTop: 360, above: 0, below: 0 });
  });
  test('asks for room where the page ends first', () => {
    expect(anchorScroll({ was: 200, now: 520, scrollTop: 0, maxScroll: 100 })).toEqual({ scrollTop: 320, above: 0, below: 220 });
    expect(anchorScroll({ was: 200, now: 120, scrollTop: 30, maxScroll: 100 })).toEqual({ scrollTop: 0, above: 50, below: 0 });
  });
});
