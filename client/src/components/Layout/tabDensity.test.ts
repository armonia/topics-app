/**
 * The density rule of the tab bar, as a pure function: which mode, which widths.
 * @covers LAYOUT-42
 */
import { describe, expect, it } from 'bun:test';
import { tabDensity, type TabDensityTab } from './tabDensity';

const mixedTabs: TabDensityTab[] = [
  { naturalPx: 150, active: true },
  { naturalPx: 150, active: false },
  { naturalPx: 200, active: false },
  { naturalPx: 150, active: false },
  { naturalPx: 150, active: false },
  { naturalPx: 150, active: false },
];

const gapPx = 6;
const tabHeightPx = 28;

describe('tabDensity', () => {
  it('keeps today’s widths while every tab and gap fits', () => {
    expect(tabDensity(1_000, gapPx, tabHeightPx, mixedTabs)).toEqual({
      mode: 'full',
      widths: [150, 150, 200, 150, 150, 150],
    });
  });

  it('shrinks tabs evenly in compact mode without crossing their floors', () => {
    const result = tabDensity(600, gapPx, tabHeightPx, mixedTabs);
    expect(result.mode).toBe('compact');
    expect(result.widths[0]).toBeGreaterThanOrEqual(120);
    for (const [index, width] of result.widths.entries()) {
      if (index !== 0) expect(width).toBeGreaterThanOrEqual(76);
    }
  });

  it('turns inactive tabs into squares and keeps the active tab readable', () => {
    const result = tabDensity(300, gapPx, tabHeightPx, mixedTabs);
    expect(result.mode).toBe('square');
    expect(result.widths[0]).toBeGreaterThanOrEqual(96);
    for (const [index, width] of result.widths.entries()) {
      if (index !== 0) expect(width).toBe(tabHeightPx);
    }
  });

  it('keeps a single tab inside the available width down to its square size', () => {
    const result = tabDensity(64, gapPx, tabHeightPx, [{ naturalPx: 300, active: true }]);
    expect(result.mode).toBe('square');
    expect(result.widths[0]).toBeLessThanOrEqual(64);
    expect(result.widths[0]).toBeGreaterThanOrEqual(tabHeightPx);
    expect(tabDensity(500, gapPx, tabHeightPx, [{ naturalPx: 16, active: true }]).widths[0]).toBeGreaterThanOrEqual(tabHeightPx);
  });

  it('honors degraded-mode floors when natural widths are unusually small', () => {
    const compact = tabDensity(200, 0, tabHeightPx, [
      { naturalPx: 200, active: true },
      { naturalPx: 16, active: false },
    ]);
    expect(compact.mode).toBe('compact');
    expect(compact.widths[0]).toBeGreaterThanOrEqual(120);
    expect(compact.widths[1]).toBeGreaterThanOrEqual(76);

    const square = tabDensity(124, 0, tabHeightPx, [
      { naturalPx: 80, active: true },
      { naturalPx: 60, active: false },
    ]);
    expect(square.mode).toBe('square');
    expect(square.widths[0]).toBeGreaterThanOrEqual(96);
    expect(square.widths[1]).toBe(tabHeightPx);
  });

  it('keeps the narrowest multi-tab layout monotone and scrolls only below square capacity', () => {
    const availableWidths = [1_000, 700, 600, 500, 340, 266, 240];
    const usedWidths = availableWidths.map((available) => {
      const result = tabDensity(available, gapPx, tabHeightPx, mixedTabs);
      return result.widths.reduce((sum, width) => sum + width, 0) + gapPx * (mixedTabs.length - 1);
    });
    for (let index = 1; index < usedWidths.length; index += 1) {
      expect(usedWidths[index]).toBeLessThanOrEqual(usedWidths[index - 1]!);
    }
    expect(tabDensity(240, gapPx, tabHeightPx, mixedTabs).mode).toBe('scroll');
  });

  it('returns the same result for the same input', () => {
    const first = tabDensity(300, gapPx, tabHeightPx, mixedTabs);
    expect(tabDensity(300, gapPx, tabHeightPx, mixedTabs)).toEqual(first);
  });

  it('returns an empty full layout for no tabs', () => {
    expect(tabDensity(0, gapPx, tabHeightPx, [])).toEqual({ mode: 'full', widths: [] });
  });
});

/** @covers LAYOUT-TABS-01 */
describe('tabDensity, squeezing tabs that are as wide as their names', () => {
  const tabs = (active: number, weights: number[] = []): TabDensityTab[] =>
    [200, 200, 200].map((naturalPx, index) => ({ naturalPx, active: index === active, weight: weights[index] }));

  it('takes most from the least recently used', () => {
    expect(tabDensity(450, 0, 28, tabs(0, [1, 2, 3]), true)).toEqual({ mode: 'compact', widths: [158, 150, 142] });
  });

  it('cuts the long names first and leaves a short one whole, however old', () => {
    const mixed = [320, 280, 160].map((naturalPx, index) => ({ naturalPx, active: index === 0, weight: index + 1 }));
    const [first, second, short] = tabDensity(600, 0, 28, mixed, true).widths;
    expect(short).toBe(160);
    expect(first! + second!).toBeCloseTo(440, 0);
    expect(first).toBeGreaterThan(second!);
  });

  it('takes the long names down to 96 before a short one, even one wider than what is left of them', () => {
    const mixed = [96, 146, 239, 312].map((naturalPx, index) => ({ naturalPx, active: index === 0 }));
    expect(tabDensity(460, 0, 28, mixed, true).widths).toEqual([96, 146, 109, 109]);
  });

  it('cuts the short names only once the long ones are at 96', () => {
    const mixed = [146, 146, 300].map((naturalPx, index) => ({ naturalPx, active: index === 0 }));
    expect(tabDensity(340, 0, 28, mixed, true).widths).toEqual([122, 122, 96]);
  });

  it('under 96px a tab, cuts a short name no more than a long one used longer ago', () => {
    const weights = [1, 8, 3, 5, 7, 6, 2];
    const mixed = [268, 214, 281, 278, 129, 243, 155].map((naturalPx, index) => ({ naturalPx, active: index === 0, weight: weights[index]! }));
    const { widths } = tabDensity(642, 0, 28, mixed, true);
    expect(widths[4]!).toBeGreaterThanOrEqual(widths[1]!);
    expect(widths[6]!).toBeGreaterThanOrEqual(widths[3]!);
  });

  it('gives the same widths whichever tab is in front', () => {
    // 330px: under the active tab's own floor of 120, the case a change of tab used to move.
    const widths = [0, 1, 2].map((active) => tabDensity(330, 0, 28, tabs(active), true).widths);
    expect(widths).toEqual([[110, 110, 110], [110, 110, 110], [110, 110, 110]]);
  });

  it('keeps 120px for the active tab when the strip cannot give every tab 96', () => {
    expect(tabDensity(280, 0, 28, tabs(1), true).widths).toEqual([80, 120, 80]);
  });
});

/** @covers LAYOUT-TABS-01 */
describe('tabDensity, long names in the room left over', () => {
  const tab = (wholePx: number, active = false): TabDensityTab => ({ naturalPx: Math.min(320, wholePx), wholePx, active });
  const used = (widths: readonly number[]) => widths.reduce((sum, width) => sum + width, 0) + gapPx * (widths.length - 1);

  it('gives every name its whole width while there is room', () => {
    expect(tabDensity(1_400, gapPx, tabHeightPx, [tab(640, true), tab(150), tab(410)], true)).toEqual({ mode: 'full', widths: [640, 150, 410] });
    expect(tabDensity(1_400, gapPx, tabHeightPx, [tab(640, true)], true).widths).toEqual([640]);
    expect(tabDensity(500, gapPx, tabHeightPx, [tab(640, true)], true)).toEqual({ mode: 'full', widths: [500] });
  });

  it('shares a shorter room among the long ones, up to one width, and never fills past it', () => {
    const { mode, widths } = tabDensity(1_300, gapPx, tabHeightPx, [tab(640, true), tab(150), tab(410), tab(700)], true);
    expect(mode).toBe('full');
    expect(widths[1]).toBe(150);
    expect(widths[0]).toBeCloseTo(widths[3]!, 1);
    expect(widths.every((width, i) => i === 1 || width >= 320)).toBe(true);
    expect(used(widths)).toBeLessThanOrEqual(1_300);
    expect(used(widths)).toBeGreaterThan(1_299);
  });

  it('a tab opened beside them moves nobody while there is room, and only the long ones when there is not', () => {
    const before = [tab(640, true), tab(150), tab(200)];
    const after = [...before, tab(180)];
    expect(tabDensity(1_400, gapPx, tabHeightPx, after, true).widths.slice(0, 3)).toEqual(tabDensity(1_400, gapPx, tabHeightPx, before, true).widths);
    const tight = tabDensity(1_050, gapPx, tabHeightPx, after, true);
    expect(tight.mode).toBe('full');
    expect(tight.widths.slice(1)).toEqual([150, 200, 180]);
    expect(tight.widths[0]).toBeLessThan(640);
  });

  it('squeezes at the same width as before: the room over 320 decides nothing', () => {
    const plain = [320, 320, 320, 320].map((naturalPx, i): TabDensityTab => ({ naturalPx, active: i === 0 }));
    const long = plain.map((t) => ({ ...t, wholePx: 700 }));
    for (const room of [1_298, 1_297, 900, 400, 200]) expect(tabDensity(room, gapPx, tabHeightPx, long, true).mode).toBe(tabDensity(room, gapPx, tabHeightPx, plain, true).mode);
    expect(tabDensity(900, gapPx, tabHeightPx, long, true)).toEqual(tabDensity(900, gapPx, tabHeightPx, plain, true));
  });

  it('gives the same widths whichever tab is in front', () => {
    const at = (front: number) => tabDensity(1_300, gapPx, tabHeightPx, [640, 150, 410, 700].map((px, i) => tab(px, i === front)), true).widths;
    expect(at(1)).toEqual(at(0));
    expect(at(3)).toEqual(at(0));
  });
});
