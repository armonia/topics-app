/**
 * The widths of the tabs while a divider moves (LAYOUT-TABS-01). The strip is
 * resized on every frame, and a React commit per frame is what the split budget
 * forbids: the widths go straight to the DOM, in a variable the tab's own style
 * reads first. React never writes that variable, so removing it at the release
 * gives the tab back the width React knows.
 */
import { tabDensity } from './tabDensity';
import { numbersShown, type StripTab } from './stripTab';

const LIVE_WIDTH = '--tab-live-width';

export interface StripMeasure { availablePx: number; gapPx: number; tabHeightPx: number }

/** The width React gave the tab, unless a drag is writing another one. */
export const liveTabWidth = (px: number): string => `var(${LIVE_WIDTH}, ${px}px)`;

/** The plan of a strip this wide. */
export function stripPlan(measure: StripMeasure, tabs: readonly StripTab[], byName: boolean) {
  const { mode, widths } = tabDensity(measure.availablePx, measure.gapPx, measure.tabHeightPx, tabs, byName);
  return {
    widths,
    /** What a tab DRAWS, beyond its width: only a change of this needs React. */
    drawn: JSON.stringify([mode, tabs.map((tab, i) => numbersShown(tab, widths[i]!))]),
  };
}

/** Whether tabs this wide need more than the strip has: its own room, not what the number at its end leaves it. */
export const stripOverflows = ({ availablePx, gapPx }: StripMeasure, widths: readonly number[]): boolean =>
  widths.reduce((total, width) => total + width + gapPx, -gapPx) > availablePx + 1;

const tabsOf = (strip: HTMLElement) => strip.querySelectorAll<HTMLElement>('[role="tab"][data-pane-id]');

export function writeLiveWidths(strip: HTMLElement, tabs: readonly StripTab[], widths: readonly number[]): void {
  const byId = new Map(tabs.map((tab, i) => [tab.paneId, widths[i]!]));
  for (const tab of tabsOf(strip)) {
    const width = byId.get(tab.dataset.paneId!);
    if (width !== undefined) tab.style.setProperty(LIVE_WIDTH, `${width}px`);
  }
}

export function clearLiveWidths(strip: HTMLElement): void {
  for (const tab of tabsOf(strip)) tab.style.removeProperty(LIVE_WIDTH);
}
