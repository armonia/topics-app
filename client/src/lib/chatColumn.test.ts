/** @covers CHAT-WORK-01, TOPIC-BROWSER-01 */
import { describe, expect, test } from 'bun:test';
import { shareColumn, type PanelAsk, type Room, type Span, type WindowAsk } from './chatColumn';

/** The chat of the report: 1440 wide, the files open, a question with two pictures, three pages. Its top is at y 46. */
const text = { left: 82, right: 886, top: 764, bottom: 846 };
const tall = { left: 82, right: 886, top: 200, bottom: 704 };
const room: Room = { width: 962, floor: 704, text };
const win = (over: Partial<WindowAsk> = {}): WindowAsk => ({ box: { left: 568, right: 962, top: 0, bottom: 357 }, turn: 0, overQuestion: 'no', overText: 'no', ...over });
const panel = (over: Partial<PanelAsk> = {}): PanelAsk => ({ box: { left: 634, right: 954, top: 44, bottom: 700 }, height: 420, turn: 0, overQuestion: false, ...over });
const meet = (a: Span, b: Span) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
const spanOf = (p: { top: number; bottom: number }) => ({ left: 634, right: 954, ...p });

describe('the right side of a chat has one judge', () => {
  test('a question, the window and the panel: the window is its bar, the panel is under it, the question is whole', () => {
    for (const turns of [[0, 0], [0, 1], [1, 2]] as const) {
      const got = shareColumn({ ...room, question: tall }, win({ turn: turns[0] }), panel({ turn: turns[1], overQuestion: true }));
      expect(got.window!.folded).toBe(true);
      expect(got.panel!.folded).toBe(false);
      expect(got.panel!.bottom - got.panel!.top).toBeGreaterThanOrEqual(96);
      const [w, p] = [got.window!.box, spanOf(got.panel!)];
      expect([meet(w, p), meet(w, tall), meet(p, tall)]).toEqual([false, false, false]);
    }
  });
  test('the window brought back by hand may cover the question, and the panel keeps its head', () => {
    const got = shareColumn({ ...room, question: tall }, win({ turn: 2, overQuestion: 'opened', overText: 'opened' }), panel({ turn: 1, overQuestion: true }));
    expect(got.window!.folded).toBe(false);
    expect(got.window!.box.bottom - got.window!.box.top).toBe(357);
    expect(got.panel).toMatchObject({ folded: true, gone: false, top: 44 });
    expect(got.window!.box.top).toBeGreaterThanOrEqual(44 + 36);
  });
  test('asked for with just enough room over the question: a little shorter, under the head of the panel, and the question is whole', () => {
    const mid = { ...tall, top: 262 };
    const got = shareColumn({ ...room, question: mid }, win({ turn: 2, overQuestion: 'opened', overText: 'opened' }), panel({ turn: 1 }));
    expect(got.window).toMatchObject({ folded: false, box: { top: 88, bottom: 254 } });
    expect(got.panel).toMatchObject({ folded: true, gone: false, top: 44 });
  });
  test('a question that comes after the window was opened is not covered by it', () => {
    const got = shareColumn({ ...room, question: tall }, win({ turn: 1, overText: 'opened' }), null);
    expect(got.window!.folded).toBe(true);
    expect(meet(got.window!.box, tall)).toBe(false);
  });
  test('a low question: the window stays a window and ends above it', () => {
    const low = { ...tall, top: 560 };
    const got = shareColumn({ ...room, question: low }, win({ overText: 'opened', box: { left: 568, right: 962, top: 340, bottom: 690 } }), null);
    expect(got.window).toMatchObject({ folded: false, box: { top: 202, bottom: 552 } });
  });
  test('the panel opened by hand is seen even where a question leaves it nothing', () => {
    const high = { ...tall, top: 110 };
    expect(shareColumn({ ...room, question: high }, null, panel({ turn: 1, overQuestion: true })).panel).toMatchObject({ folded: false, top: 44, bottom: 700 });
    expect(shareColumn({ ...room, question: high }, null, panel({ turn: 1 })).panel).toMatchObject({ folded: true });
  });
  test('room for both: neither is folded, and they do not meet', () => {
    for (const turn of [0, 2]) {
      const got = shareColumn(room, win({ turn, overText: 'opened', box: { left: 518, right: 938, top: 384, bottom: 704 } }), panel({ turn: 1 }));
      expect([got.window!.folded, got.panel!.folded]).toEqual([false, false]);
      expect(meet(got.window!.box, spanOf(got.panel!))).toBe(false);
      expect(got.panel!.bottom - got.panel!.top).toBeGreaterThanOrEqual(200);
    }
  });
  test('the text: the window moves beside it, grows narrower, or is its bar', () => {
    const at = (width: number, right: number) => shareColumn({ width, floor: 704, text: { ...text, left: right - 804, right } }, win({ box: { left: right - 100, right: right + 294, top: 300, bottom: 657 } }), null).window!;
    expect(at(2_000, 1_400)).toEqual({ folded: false, box: { left: 1_408, right: 1_802, top: 300, bottom: 657 } });
    expect(at(1_720, 1_400)).toMatchObject({ folded: false, box: { left: 1_408, right: 1_712 } });
    expect(at(1_500, 1_400).folded).toBe(true);
  });
  test('with no words in the chat, or put there by hand, the window stays where it was left', () => {
    expect(shareColumn({ width: 962, floor: 900 }, win(), null).window).toEqual({ folded: false, box: win().box });
    expect(shareColumn({ ...room, question: tall }, win({ turn: 1, overQuestion: 'placed', overText: 'placed' }), null).window).toEqual({ folded: false, box: win().box });
  });
  test('the bar of pages that are all on loan stays a bar, off the question', () => {
    const got = shareColumn({ ...room, question: tall }, win({ bar: true, box: { left: 518, right: 938, top: 640, bottom: 676 } }), null).window!;
    expect(got).toEqual({ folded: false, box: { left: 518, right: 938, top: 156, bottom: 192 } });
  });
  test('the panel begins under a message opened whole on the top line', () => {
    expect(shareColumn({ ...room, line: { left: 82, right: 886, top: 0, bottom: 254 } }, null, panel()).panel).toMatchObject({ top: 262, bottom: 700 });
  });
});
