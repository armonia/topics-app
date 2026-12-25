/**
 * @covers CHAT-MYPROMPTS-01
 */
import { describe, expect, it } from 'bun:test';
import { firstRowBelow } from './useReadingPrompt';

describe('firstRowBelow', () => {
  const rows = (bottoms: number[]) => {
    let reads = 0;
    return { list: bottoms.map((bottom) => ({ getBoundingClientRect: () => { reads++; return { bottom }; } })), reads: () => reads };
  };
  it('finds the row the edge falls in', () => {
    expect(firstRowBelow(rows([10, 40, 90]).list, 36)).toBe(1);
    expect(firstRowBelow(rows([10, 40, 90]).list, 0)).toBe(0);
  });
  it('is -1 when every row is above, and with no rows', () => {
    expect(firstRowBelow(rows([10, 40]).list, 40)).toBe(-1);
    expect(firstRowBelow([], 0)).toBe(-1);
  });
  it('reads a handful of boxes, not all of them', () => {
    const r = rows(Array.from({ length: 200 }, (_, i) => i * 10));
    firstRowBelow(r.list, 1234);
    expect(r.reads()).toBeLessThanOrEqual(8);
  });
});
