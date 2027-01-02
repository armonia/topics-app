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
    expect(tabDensity(500, 0, 28, tabs(0, [1, 2, 3]), true)).toEqual({ mode: 'compact', widths: [174.67, 166.67, 158.67] });
  });

  it('cuts the long names first and leaves a short one whole, however old', () => {
    const mixed = [320, 280, 160].map((naturalPx, index) => ({ naturalPx, active: index === 0, weight: index + 1 }));
    const [first, second, short] = tabDensity(600, 0, 28, mixed, true).widths;
    expect(short).toBe(160);
    expect(first! + second!).toBeCloseTo(440, 0);
    expect(first).toBeGreaterThan(second!);
  });

  it('cuts a name shorter than 160 only once the long ones are down to two words', () => {
    const at = (room: number) => tabDensity(room, 0, 28, [156, 156, 300].map((naturalPx, index) => ({ naturalPx, active: index === 0 })), true).widths;
    expect(at(460)).toEqual([156, 156, 148]);
    expect(at(450)).toEqual([153, 153, 144]);
  });

  it('never takes two words away in a strip of 600 or more: past that it is wider than its room', () => {
    for (const count of [6, 20, 40]) for (const room of [600, 1_000, 1_400]) {
      const names = Array.from({ length: count }, (_, i) => 100 + 20 * (i % 12));
      const { widths } = tabDensity(room, 6, 28, names.map((naturalPx, i) => ({ naturalPx, active: i === 3 })), true);
      for (const [i, width] of widths.entries()) expect(width, `${names[i]} of ${count} in ${room}`).toBeGreaterThanOrEqual(Math.min(names[i]!, 144));
    }
  });

  it('in a narrower strip too, a short name is whole while a longer one has something to give', () => {
    const tabs = [96, 126, 300, 300].map((naturalPx, i) => ({ naturalPx, active: i === 0 }));
    const { widths } = tabDensity(466, 6, 28, tabs, true);
    expect(widths.map(Math.round)).toEqual([96, 126, 113, 113]);
    // Nothing left in the long ones: now the short one gives too.
    expect(tabDensity(420, 6, 28, tabs, true).widths.map(Math.round)).toEqual([96, 114, 96, 96]);
  });

  it('in a narrower strip keeps 96, so a cell of 340 shows three tabs of six; a shorter name stays whole', () => {
    const at = (room: number) => tabDensity(room, 6, 28, [300, 300, 300, 300, 300, 90].map((naturalPx, i) => ({ naturalPx, active: i === 0 })), true).widths;
    expect(at(599)).toEqual([96, 96, 96, 96, 96, 90]);
    expect(at(300)).toEqual([96, 96, 96, 96, 96, 90]);
    expect(at(600)).toEqual([144, 144, 144, 144, 144, 90]);
  });

  it('in a narrow strip a tab with questions behind it keeps the room of their number', () => {
    expect(tabDensity(300, 6, 28, [{ naturalPx: 300, active: true }, { naturalPx: 300, active: false, leastPx: 113 }, { naturalPx: 300, active: false }], true).widths).toEqual([96, 113, 96]);
  });

  it('gives the same widths whichever tab is in front, squeezed or scrolling', () => {
    for (const room of [480, 300]) {
      const widths = [0, 1, 2].map((active) => tabDensity(room, 0, 28, tabs(active), true).widths);
      expect(widths[1]).toEqual(widths[0]!);
      expect(widths[2]).toEqual(widths[0]!);
    }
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
