/** @covers LAYOUT-TABS-02, LAYOUT-42 */
import { describe, expect, test } from 'bun:test';
import { tabDensity } from './tabDensity';
import { numbersShown, stripTab, type StripTab } from './stripTab';
import type { ProjectTabWant } from './projectTabFit';

const numbers: ProjectTabWant[] = [{ kind: 'git', px: 29 }, { kind: 'processes', px: 29 }, { kind: 'files', px: 29 }, { kind: 'budget', px: 53 }];
const shop = (over: Partial<Parameters<typeof stripTab>[0]> = {}) => stripTab({ paneId: 'shop', active: false, namePx: 190, wholePx: 190, numbers, ...over });
const chat = (n: number): StripTab => stripTab({ paneId: `chat-${n}`, active: n === 0, namePx: 200, wholePx: 200 });
const strip = (count: number, project: StripTab) => [...Array.from({ length: count - 1 }, (_, n) => chat(n)), project];
const widthIn = (available: number, tabs: readonly StripTab[]) => ({ px: tabDensity(available, 6, 28, tabs, true).widths.at(-1)! });

describe('what a project tab gives up, and in which order', () => {
  test('the name first: cut, with every number still there', () => {
    const tab = shop();
    expect(numbersShown(tab, tab.naturalPx)).toHaveLength(4);
    expect(numbersShown(tab, tab.naturalPx - 46)).toHaveLength(4);
  });
  test('then the numbers, the files before the processes, git and the budget', () => {
    const tab = shop();
    expect(numbersShown(tab, 144 + 111)).toEqual(['git', 'processes', 'budget']);
    expect(numbersShown(tab, 144 + 53)).toEqual(['budget']);
    expect(numbersShown(tab, 144)).toEqual([]);
  });
  test('never the questions: no strip, however full, takes the room of their number', () => {
    for (const asked of [1, 12, 140]) {
      const project = shop({ asked });
      const chip = 27 + 8 * String(Math.min(asked, 100)).length;
      for (let count = 2; count <= 30; count += 1) for (const available of [500, 1_000, 1_400, 3_400]) {
        // Face, chip and padding, some letters and the ring.
        expect(widthIn(available, strip(count, project)).px, `${count} tabs in ${available}, ${asked} asked`).toBeGreaterThanOrEqual(26 + chip + 52);
      }
    }
  });
  test('twenty tabs at 1024: every name keeps two words, and the strip scrolls', () => {
    for (const asked of [0, 2]) {
      const { mode, widths } = tabDensity(1_000, 6, 28, strip(20, shop({ asked })), true);
      expect(mode).toBe('compact');
      expect(new Set(widths)).toEqual(new Set([144]));
    }
  });
  test('on the phone, down to its face it is the icon and the number', () => {
    const { mode, widths } = tabDensity(800, 6, 28, strip(20, shop({ asked: 2 })));
    expect(mode).toBe('square');
    expect(widths.at(-1)).toBe(61);
  });
});
