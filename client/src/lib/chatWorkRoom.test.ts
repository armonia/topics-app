/** @covers CHAT-WORK-01 */
import { describe, expect, test } from 'bun:test';
import { workPanelRoom } from './chatWorkRoom';

const free = { left: 520, right: 840, top: 90, bottom: 726 };
const wide = (top: number, bottom: number) => ({ left: 256, right: 848, top, bottom });

describe('the work panel takes the room left in its column', () => {
  test('alone it has all of it', () => {
    expect(workPanelRoom(free, [], [])).toMatchObject({ top: 90, bottom: 726 });
  });
  test('it ends above a question, and above the window of the pages', () => {
    expect(workPanelRoom(free, [], [wide(562, 710)])).toEqual({ top: 90, bottom: 554 });
    expect(workPanelRoom(free, [], [wide(562, 710), { left: 420, right: 840, top: 410, bottom: 730 }])).toEqual({ top: 90, bottom: 402 });
  });
  test('it begins under a message opened whole on the top line', () => {
    expect(workPanelRoom(free, [wide(46, 300)], [])).toEqual({ top: 308, bottom: 726 });
  });
  test('what is beside it, or scrolled away, takes nothing', () => {
    expect(workPanelRoom(free, [], [{ left: 0, right: 500, top: 300, bottom: 500 }, wide(900, 1_000), wide(-200, -50)])).toMatchObject({ top: 90, bottom: 726 });
  });
  test('a window dragged over its head by hand does not squash it', () => {
    expect(workPanelRoom(free, [], [wide(120, 440)])).toMatchObject({ top: 90, bottom: 726 });
    expect(workPanelRoom(free, [], [wide(120, 440), wide(562, 710)])).toMatchObject({ top: 90, bottom: 554 });
  });
});
