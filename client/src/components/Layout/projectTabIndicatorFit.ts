/**
 * WHAT A PROJECT TAB SAYS BESIDE ITS NAME, and what it gives up first
 * (LAYOUT-USAB-04): uncommitted git changes, live processes, open files and
 * the week's budget ("1%/30%"). The arithmetic lives here, apart from the bar,
 * so the drop order can be checked without mounting anything.
 *
 * The tab's width is the bar's decision (`tabDensity`): full when the bar has
 * room, squeezed when it has not. What fits in that width is decided here, from
 * an estimate of each indicator's width, so the label never goes under its
 * minimum: the indicators give way, never the name.
 */
import type { TabDensityMode } from './tabDensity';

export type ProjectTabIndicatorKind = 'git' | 'processes' | 'files' | 'budget';

export interface ProjectTabIndicator {
  kind: ProjectTabIndicatorKind;
  /** What the tab writes: "3", "2", "1%/30%". */
  text: string;
  /** What the indicator counts, in words: its tooltip. */
  title: string;
}

/** The order the indicators sit in, left to right. */
const PROJECT_TAB_INDICATOR_ORDER: readonly ProjectTabIndicatorKind[] = ['git', 'processes', 'files', 'budget'];

/**
 * The order they leave in when the room runs out: files first, then processes,
 * then git, the budget last. It is also their `data-usability-priority`, low to
 * high (D24 U10), so a measurement can read the order off the DOM.
 */
export const PROJECT_TAB_DROP_ORDER: readonly ProjectTabIndicatorKind[] = ['files', 'processes', 'git', 'budget'];

/** The indicator's priority: 1 leaves first, 4 stays longest. */
export function indicatorPriority(kind: ProjectTabIndicatorKind): number {
  return PROJECT_TAB_DROP_ORDER.indexOf(kind) + 1;
}

/** The label's minimum width (`min-w-14`): the name is never squeezed under it to make room for a number. */
export const PROJECT_TAB_TITLE_MIN_PX = 56;

/** The icon in front of a count, and the gap between them (`gap-0.5`). The budget has no icon: "%/%" names it. */
const ICON_PX = 10;
const ICON_GAP_PX = 2;
/** The gap between two indicators (`gap-1.5`). */
const BETWEEN_PX = 6;

/**
 * The width of one character at `text-mini` (11px), tabular digits: measured
 * glyph advances of the UI font, rounded up so the estimate errs toward giving
 * the label more room, never less.
 */
function charPx(ch: string): number {
  if (ch === '%') return 9.5;
  if (ch === '/' || ch === '.' || ch === ',') return 4;
  return 7;
}

/** How wide an indicator draws, in px. */
export function indicatorWidthPx(indicator: Pick<ProjectTabIndicator, 'kind' | 'text'>): number {
  const text = [...indicator.text].reduce((sum, ch) => sum + charPx(ch), 0);
  return indicator.kind === 'budget' ? text : ICON_PX + ICON_GAP_PX + text;
}

/**
 * The tab's own chrome around the label and the indicators: padding, the lead
 * glyph (14), the slot (20, pulled 2 into the padding) and the three gaps
 * between lead, label, indicators and slot. Full tabs use `px-2 gap-2`,
 * squeezed ones `px-1 gap-1` (see the tab's class in `PaneTabBar`).
 */
export function projectTabChromePx(density: TabDensityMode): number {
  const full = density === 'full';
  const padding = full ? 16 : 8;
  const gap = full ? 8 : 4;
  return padding + 14 + 18 + 3 * gap;
}

/**
 * The indicators that fit a project tab of `tabPx`, in display order. They are
 * dropped one at a time in `PROJECT_TAB_DROP_ORDER` until what is left fits
 * beside a label of `PROJECT_TAB_TITLE_MIN_PX`; with no room even for the
 * budget, none is shown. `tabPx` undefined is a tab with the whole row (the
 * window's title tab): everything is shown.
 */
export function fitProjectTabIndicators(
  indicators: readonly ProjectTabIndicator[],
  tabPx: number | undefined,
  density: TabDensityMode,
): ProjectTabIndicator[] {
  const ordered = PROJECT_TAB_INDICATOR_ORDER
    .map((kind) => indicators.find((i) => i.kind === kind))
    .filter((i): i is ProjectTabIndicator => !!i);
  if (tabPx === undefined) return ordered;
  if (density === 'square' || density === 'scroll') return [];
  const room = tabPx - projectTabChromePx(density) - PROJECT_TAB_TITLE_MIN_PX;
  let shown = ordered;
  for (const kind of PROJECT_TAB_DROP_ORDER) {
    if (widthOf(shown) <= room) break;
    shown = shown.filter((i) => i.kind !== kind);
  }
  return widthOf(shown) <= room ? shown : [];
}

function widthOf(indicators: readonly ProjectTabIndicator[]): number {
  if (indicators.length === 0) return 0;
  return indicators.reduce((sum, i) => sum + indicatorWidthPx(i), 0) + BETWEEN_PX * (indicators.length - 1);
}

export type BudgetTone = 'ok' | 'warn' | 'over';

/** The budget's ink: amber from 80% of the cap, red at or past it, as `WeeklyBudgetMeter`. */
export function budgetTone(usedPct: number, capPct: number): BudgetTone {
  const ratio = capPct > 0 ? usedPct / capPct : 0;
  return ratio >= 1 ? 'over' : ratio >= 0.8 ? 'warn' : 'ok';
}
