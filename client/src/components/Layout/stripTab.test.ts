/** @covers LAYOUT-TABS-02, LAYOUT-42 */
import { describe, expect, test } from 'bun:test';
import { tabDensity } from './tabDensity';
import { numbersShown, stripTab, type StripTab } from './stripTab';
import type { ProjectTabWant } from './projectTabFit';

const numbers: ProjectTabWant[] = [{ kind: 'git', px: 29 }, { kind: 'processes', px: 29 }, { kind: 'files', px: 29 }, { kind: 'budget', px: 53 }];
const shop = (over: Partial<Parameters<typeof stripTab>[0]> = {}) => stripTab({ paneId: 'shop', active: false, namePx: 190, wholePx: 190, numbers, ...over });
const chat = (n: number): StripTab => stripTab({ paneId: `chat-${n}`, active: n === 0, namePx: 200, wholePx: 200 });
const strip = (count: number, project: StripTab) => [...Array.from({ length: count - 1 }, (_, n) => chat(n)), project];
const widthIn = (available: number, tabs: readonly StripTab[]) => {
  const { mode, widths } = tabDensity(available, 6, 28, tabs, true);
  return { mode, px: widths.at(-1)!, total: widths.reduce((a, b) => a + b, 0) + 6 * (tabs.length - 1) };
};

describe('what a project tab gives up, and in which order', () => {
  test('the name first: cut, with every number still there', () => {
    const tab = shop();
    expect(numbersShown(tab, tab.naturalPx)).toHaveLength(4);
    expect(numbersShown(tab, tab.naturalPx - 94)).toHaveLength(4);
  });
  test('then the numbers, the files before the processes, git and the budget', () => {
    const tab = shop();
    expect(numbersShown(tab, 96 + 111)).toEqual(['git', 'processes', 'budget']);
    expect(numbersShown(tab, 96 + 53)).toEqual(['budget']);
    expect(numbersShown(tab, 96)).toEqual([]);
  });
  test('never the questions: no strip, however full, takes the room of their number', () => {
    for (const asked of [1, 12, 140]) {
      const project = shop({ asked });
      const chip = 27 + 8 * String(Math.min(asked, 100)).length;
      for (let count = 2; count <= 30; count += 1) for (const available of [500, 1_000, 1_400, 3_400]) {
        const { mode, px, total } = widthIn(available, strip(count, project));
        // Face, chip and padding; the letters and the ring too while it has a name.
        expect(px, `${mode}, ${count} tabs in ${available}, ${asked} asked`).toBeGreaterThanOrEqual(26 + chip + (mode === 'square' || mode === 'scroll' ? 0 : 52));
        if (mode !== 'scroll') expect(total).toBeLessThanOrEqual(available + 0.5);
      }
    }
  });
  test('twenty tabs at 1024: a face and its number, the others squares', () => {
    const { mode, widths } = tabDensity(1_000, 6, 28, strip(20, shop({ asked: 2 })), true);
    expect(mode).toBe('square');
    expect(widths.at(-1)).toBe(61);
    expect(new Set(widths.slice(1, -1))).toEqual(new Set([28]));
  });
  test('with nothing asked a full strip is as it was', () => {
    expect(widthIn(1_000, strip(20, shop())).px).toBe(28);
  });
});
