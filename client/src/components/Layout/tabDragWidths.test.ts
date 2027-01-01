/**
 * The widths written while a divider moves are the ones React gives at the release.
 * @covers LAYOUT-TABS-01
 */
import { expect, test } from 'bun:test';
import { tabDensity } from './tabDensity';
import { clearLiveWidths, liveTabWidth, stripPlan, writeLiveWidths, type StripTab } from './tabDragWidths';

const tabs: StripTab[] = [
  { paneId: 'a', naturalPx: 260, active: true, weight: 1 },
  { paneId: 'b', naturalPx: 200, active: false, weight: 2 },
];
const at = (availablePx: number) => ({ availablePx, gapPx: 4, tabHeightPx: 28 });
const wants = new Map([['b', [{ kind: 'git' as const, px: 30 }]]]);

test('a squeezed strip gets the widths of the density rule, and only its density needs React', () => {
  const [wider, narrower] = [at(400), at(380)].map((m) => stripPlan(m, tabs, wants, true));
  expect(narrower!.widths).toEqual(tabDensity(380, 4, 28, tabs, true).widths);
  expect(narrower!.widths).not.toEqual(wider!.widths);
  expect(narrower!.drawn).toBe(wider!.drawn);
  expect(stripPlan(at(470), tabs, wants, true).drawn).not.toBe(wider!.drawn);
});

test('a number that fits beside a name takes its room and needs React', () => {
  expect(stripPlan(at(470), tabs, wants, true).widths).toEqual([260, 200]);
  const roomy = stripPlan(at(600), tabs, wants, true);
  expect(roomy.widths).toEqual([260, 230]);
  expect(roomy.drawn).not.toBe(stripPlan(at(470), tabs, wants, true).drawn);
});

test('a long name grows before any number is written', () => {
  const long: StripTab[] = [{ ...tabs[0]!, wholePx: 400 }, tabs[1]!];
  expect(stripPlan(at(600), long, wants, true).widths).toEqual([396, 200]);
  const short = stripPlan(at(600), long, wants, true).drawn;
  expect(stripPlan(at(640), long, wants, true).widths).toEqual([400, 230]);
  expect(stripPlan(at(640), long, wants, true).drawn).not.toBe(short);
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
