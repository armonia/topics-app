/**
 * The widths of the tabs while a divider moves (LAYOUT-TABS-01). The strip is
 * resized on every frame, and a React commit per frame is what the split budget
 * forbids: the widths go straight to the DOM, in a variable the tab's own style
 * reads first. React never writes that variable, so removing it at the release
 * gives the tab back the width React knows.
 */
import { tabDensity, type TabDensityTab } from './tabDensity';
import { shareLeftover, type ProjectTabWant } from './projectTabFit';

const LIVE_WIDTH = '--tab-live-width';

export interface StripMeasure { availablePx: number; gapPx: number; tabHeightPx: number }
export interface StripTab extends TabDensityTab { paneId: string }

/** What the strip has left once every name is whole. */
export function leftoverPx(measure: Pick<StripMeasure, 'availablePx' | 'gapPx'>, tabs: readonly TabDensityTab[]): number {
  return measure.availablePx - tabs.reduce((sum, tab) => sum + tab.naturalPx, 0) - measure.gapPx * Math.max(0, tabs.length - 1);
}

/** The width React gave the tab, unless a drag is writing another one. */
export const liveTabWidth = (px: number): string => `var(${LIVE_WIDTH}, ${px}px)`;

/** The plan of a strip this wide: `widths` has the room of the project numbers in it. */
export function stripPlan(
  measure: StripMeasure,
  tabs: readonly StripTab[],
  wants: ReadonlyMap<string, readonly ProjectTabWant[]>,
  byName: boolean,
) {
  const { mode, widths } = tabDensity(measure.availablePx, measure.gapPx, measure.tabHeightPx, tabs, byName);
  const room = byName && mode === 'full' ? shareLeftover(leftoverPx(measure, tabs), wants) : new Map<string, number>();
  return {
    widths: widths.map((width, i) => width + (room.get(tabs[i]!.paneId) ?? 0)),
    /** What a tab DRAWS, beyond its width: only a change of this needs React. */
    drawn: JSON.stringify([mode, [...room]]),
  };
}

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
