/**
 * The widths written while a divider moves are the ones React gives at the release.
 * @covers LAYOUT-TABS-01
 */
import { expect, test } from 'bun:test';
import { tabDensity } from './tabDensity';
import { stripTab, type StripTab } from './stripTab';
import { clearLiveWidths, liveTabWidth, stripOverflows, stripPlan, writeLiveWidths } from './tabDragWidths';

const tabs: StripTab[] = [
  { paneId: 'a', naturalPx: 260, active: true, weight: 1 },
  stripTab({ paneId: 'b', namePx: 200, wholePx: 200, active: false, numbers: [{ kind: 'git', px: 30 }] }),
];
const at = (availablePx: number) => ({ availablePx, gapPx: 4, tabHeightPx: 28 });

test('a squeezed strip gets the widths of the density rule, and React only when something else is drawn', () => {
  const [wider, narrower] = [at(400), at(390)].map((m) => stripPlan(m, tabs, true));
  expect(narrower!.widths).toEqual(tabDensity(390, 4, 28, tabs, true).widths);
  expect(narrower!.widths).not.toEqual(wider!.widths);
  expect(narrower!.drawn).toBe(wider!.drawn);
  expect(stripPlan(at(500), tabs, true).drawn).not.toBe(wider!.drawn);
});

test('a strip its tabs fill to the last pixel does not overflow, one tab more does', () => {
  const widths = stripPlan(at(400), tabs, true).widths;
  expect(widths[0]! + widths[1]! + 4).toBeCloseTo(400, 0);
  expect(stripOverflows(at(400), widths)).toBe(false);
  expect(stripOverflows(at(400), [...widths, 96])).toBe(true);
});

test('a number that leaves needs React, the name that shortens before it does not', () => {
  const [whole, cut, gone] = [at(494), at(400), at(216)].map((m) => stripPlan(m, tabs, true));
  expect(whole!.widths).toEqual([260, 230]);
  expect(JSON.parse(cut!.drawn)).toEqual(['compact', [[], ['git']]]);
  expect(JSON.parse(gone!.drawn)).toEqual(['compact', [[], []]]);
});

test('the live width is written on the tab, and gone at the release', () => {
  const written = new Map<string, string>();
  const tab = {
    dataset: { paneId: 'a' },
    style: { setProperty: (k: string, v: string) => written.set(k, v), removeProperty: (k: string) => written.delete(k) },
  };
  const strip = { querySelectorAll: () => [tab] } as unknown as HTMLElement;
  writeLiveWidths(strip, tabs, [150, 100]);
  const [[name, value]] = [...written] as [[string, string]];
  expect(value).toBe('150px');
  expect(liveTabWidth(260)).toBe(`var(${name}, 260px)`);
  clearLiveWidths(strip);
  expect(written.size).toBe(0);
});
