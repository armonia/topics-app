/**
 * A whole pixel short of the bottom is a pixel the reader sees; under a pixel
 * is rounding (`bottomGap.ts`). The geometry is the one traced on the Linux
 * runner in chat-turn-end-still `manytool`: scroll height 1924, viewport 800,
 * and the browser's anchoring left the view at 1123. The wiring is measured end
 * to end by that spec.
 *
 * @covers CHAT-01 USAGE-20
 */
import { describe, expect, test } from 'bun:test';
import { arrivesAtBottom, endOfLoadingPinRoute, isParkedAtBottom, isVisibleGap, VISIBLE_GAP_PX } from './bottomGap';

/** Distance from the bottom of the traced scroller at `scrollTop`. */
const traced = (scrollTop: number) => 1924 - scrollTop - 800;

describe('isVisibleGap', () => {
  test('the pixel the anchoring left (1123 of 1124) is a gap the observer closes', () => {
    expect(isVisibleGap(traced(1123))).toBe(true);
  });

  test('at the bottom, or a fraction of a pixel from it, there is nothing to close', () => {
    expect(isVisibleGap(traced(1124))).toBe(false);
    expect(isVisibleGap(traced(1123.5))).toBe(false);
    expect(isVisibleGap(VISIBLE_GAP_PX - 0.01)).toBe(false);
  });

  test('more than a pixel is a gap as well', () => {
    expect(isVisibleGap(traced(1096))).toBe(true);
  });
});

describe('isParkedAtBottom', () => {
  test('at the bottom or a pixel from it the last row is on screen', () => {
    expect(isParkedAtBottom(traced(1124))).toBe(true);
    expect(isParkedAtBottom(traced(1123))).toBe(true);
  });

  test('two pixels or more from it is not parked', () => {
    expect(isParkedAtBottom(traced(1122))).toBe(false);
  });

  test('a list that got shorter under the view leaves it parked: the clamp is not a reader going up', () => {
    // WebKit, `manytool`: the tools folded away, scroll height 1911 -> 1855, scrollTop clamped 1111 -> 1055.
    expect(isParkedAtBottom(1855 - 1055 - 800)).toBe(true);
    // A reader who went up by the same 56 px from that bottom has left it.
    expect(isParkedAtBottom(1911 - 1055 - 800)).toBe(false);
  });
});

describe('endOfLoadingPinRoute', () => {
  test('the sender parked at the bottom when its turn ends gets the pin alone, never Virtuoso\'s whole-pixel aim', () => {
    expect(endOfLoadingPinRoute({ carriedTurn: true, distance: traced(1124) })).toEqual({ frames: 2 });
    expect(endOfLoadingPinRoute({ carriedTurn: true, distance: traced(1123) })).toEqual({ frames: 2 });
  });

  test('away from the bottom the tail may be missing: Virtuoso mounts it, the pin follows two frames later', () => {
    expect(endOfLoadingPinRoute({ carriedTurn: true, distance: traced(1122) })).toEqual({ viaVirtuoso: true, frames: 2 });
    expect(endOfLoadingPinRoute({ carriedTurn: true, distance: traced(0) })).toEqual({ viaVirtuoso: true, frames: 2 });
  });

  test('a history landing goes through Virtuoso even when the list reads parked: its rows are not drawn yet', () => {
    // Traced at the opening of a chat: the loading ended on an empty scroller, 800 of 800.
    expect(endOfLoadingPinRoute({ carriedTurn: false, distance: 800 - 0 - 800 })).toEqual({ viaVirtuoso: true, frames: 2 });
    expect(endOfLoadingPinRoute({ carriedTurn: false, distance: traced(1124) })).toEqual({ viaVirtuoso: true, frames: 2 });
  });

  test('with no scroller to measure, the route that mounts the tail', () => {
    expect(endOfLoadingPinRoute({ carriedTurn: true, distance: Infinity })).toEqual({ viaVirtuoso: true, frames: 2 });
  });
});

describe('arrivesAtBottom', () => {
  const at = (from: number, to: number, distance: number, byReader = true) => arrivesAtBottom({ from, to, distance, byReader });

  test('a reader who leaves the bottom by a pixel or three has not come back to it', () => {
    expect(at(1124, 1123, 1)).toBe(false);
    expect(at(1124, 1121, 3)).toBe(false);
  });

  test('climbing through the room below the last row, which goes away as fast, is not coming back', () => {
    expect(at(1124, 1104, 0)).toBe(false);
  });

  test('going down to the bottom is', () => {
    expect(at(1100, 1124, 0)).toBe(true);
    expect(at(1100, 1120, 4)).toBe(true);
    expect(at(1100, 1119, 5)).toBe(false);
  });

  test('a shorter list that brings the end to the reader is; a view that has not moved is not', () => {
    expect(at(1124, 1000, 0, false)).toBe(true);
    expect(at(1124, 1124, 0)).toBe(false);
  });
});
