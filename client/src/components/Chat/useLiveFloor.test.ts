/** @covers CHAT-SCROLL-02 */
import { describe, expect, test } from 'bun:test';
import { floorAfter, roomUnseen } from './useLiveFloor';
import { dropOf } from './useSteadyTail';

describe('the live bubble only grows (CHAT-SCROLL-02)', () => {
  test('a command that ends leaves its room to the next one', () => {
    const open = floorAfter({ height: 0, width: 0 }, { height: 182.4, width: 700 }, false);
    expect(open).toEqual({ height: 183, width: 700 });
    expect(floorAfter(open, { height: 40, width: 700 }, false).height).toBe(183);
    expect(floorAfter(open, { height: 200, width: 700 }, false).height).toBe(200);
  });
  test('a column that changed width, or a hand on the bubble, starts again', () => {
    expect(floorAfter({ height: 183, width: 700 }, { height: 90, width: 420 }, false).height).toBe(90);
    expect(floorAfter({ height: 183, width: 700 }, { height: 40, width: 700 }, true).height).toBe(0);
  });
});

describe('the room a finished turn leaves (CHAT-SCROLL-02)', () => {
  test('goes when it is below the view or the window is hidden, never under the eyes', () => {
    expect(roomUnseen(640, 700, false)).toBe(false);
    expect(roomUnseen(700, 700, false)).toBe(true);
    expect(roomUnseen(640, 700, true)).toBe(true);
  });
});

describe('what shrinks under a running turn (CHAT-SCROLL-02)', () => {
  test('a row that came down is a loss, a row that went up is output', () => {
    expect(dropOf(100, 158)).toBe(58);
    expect(dropOf(100, 60)).toBe(0);
    expect(dropOf(100, 100.3)).toBe(0);
  });
});
