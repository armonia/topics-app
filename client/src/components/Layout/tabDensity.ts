export type TabDensityMode = 'full' | 'compact' | 'square' | 'scroll';

export interface TabDensityTab {
  naturalPx: number;
  active: boolean;
  /** What its whole name would take, over `naturalPx`: given only from what the strip has left. */
  wholePx?: number;
  /** Recency rank, 1 for the most recently used: it decides who keeps more of a long name. */
  weight?: number;
  /** The least it takes while it shows its name, and down to its face, when it says what waits for the person. */
  leastPx?: number;
  facePx?: number;
  /** `byName`: the width its name is down to before a number leaves, and the least it takes in a wide strip. */
  basePx?: number;
}

export interface TabDensityResult {
  mode: TabDensityMode;
  widths: number[];
}

const COMPACT_INACTIVE_MIN_PX = 76;
const COMPACT_ACTIVE_MIN_PX = 120;
const SQUARE_ACTIVE_MIN_PX = 96;
/**
 * `byName`: what a squeezed tab keeps, some fifteen letters beside its icon and its slot: the first two words of most
 * names. Under it the strip scrolls: initials in a row told nobody which chat was which.
 */
export const TWO_WORDS_PX = 144;
/** A strip narrower than this keeps less of each name, so that a cell of 340px shows three tabs and not two. */
const WIDE_STRIP_PX = 600;
/** What that is: the icon, the start of the name and the slot. Never the initial alone. */
const NAME_START_PX = 96;
/** `byName`: a tab up to this wide carries a short name, cut only after the long ones. */
const SHORT_NAME_MAX_PX = 160;

/** Px a long name keeps over the common cut, per rank it is more recent than the fifth. */
const RECENCY_STEP_PX = 8;
const RECENCY_RANKS = 4;

/** Choose stable tab widths from the strip's available space. */
export function tabDensity(
  availablePx: number,
  gapPx: number,
  tabHeightPx: number,
  tabs: readonly TabDensityTab[],
  byName = false,
): TabDensityResult {
  if (tabs.length === 0) return { mode: 'full', widths: [] };

  const available = Math.max(0, Number.isFinite(availablePx) ? availablePx : 0);
  const gap = Math.max(0, Number.isFinite(gapPx) ? gapPx : 0);
  const height = Math.max(0, Number.isFinite(tabHeightPx) ? tabHeightPx : 0);
  const gapsTotal = gap * Math.max(0, tabs.length - 1);
  const natural = tabs.map(({ naturalPx }) => Math.max(0, Number.isFinite(naturalPx) ? naturalPx : 0));
  const totalNatural = natural.reduce((sum, width) => sum + width, 0);

  if (totalNatural + gapsTotal <= available) {
    const whole = tabs.map(({ wholePx }, index) => Math.max(natural[index]!, wholePx ?? 0));
    if (tabs.length === 1) {
      return { mode: 'full', widths: [Math.min(available, Math.max(whole[0]!, height))] };
    }
    // Long names grow into the room left over, up to one common width: a tab opened beside them takes that room back
    // first, and nobody else moves.
    const room = available - gapsTotal;
    return { mode: 'full', widths: sum(whole) <= room ? whole : commonCut(whole, natural, natural.map(() => 0), room) };
  }

  // One tab has nowhere else to give up space: let its active width continue
  // down to the square height instead of forcing an invisible overflow strip.
  if (tabs.length === 1) {
    const width = Math.min(natural[0]!, available);
    const mode = width < COMPACT_ACTIVE_MIN_PX ? 'square' : 'compact';
    return { mode, widths: [width] };
  }

  if (byName) {
    const least = tabs.map(({ basePx = TWO_WORDS_PX, leastPx = 0 }, index) =>
      Math.min(natural[index]!, available < WIDE_STRIP_PX ? Math.max(NAME_START_PX, leastPx) : basePx));
    return { mode: 'compact', widths: sum(least) + gapsTotal < available ? cutLongestFirst(natural, least, tabs, available - gapsTotal) : least };
  }

  const floors = tabs.map(({ active, leastPx = 0 }) => Math.max(active ? COMPACT_ACTIVE_MIN_PX : COMPACT_INACTIVE_MIN_PX, leastPx));
  const compactMinimum = floors.reduce((sum, width) => sum + width, 0) + gapsTotal;

  if (compactMinimum <= available) {
    const widths = natural.map((width, index) => Math.max(width, floors[index]!));
    let remainingShrink = widths.reduce((sum, width) => sum + width, 0) - (available - gapsTotal);
    let shrinkable = widths
      .map((_, index) => index)
      .filter((index) => widths[index]! > floors[index]!);

    while (remainingShrink > 0.001 && shrinkable.length > 0) {
      const equalShare = remainingShrink / shrinkable.length;
      let applied = 0;
      const next: number[] = [];
      for (const index of shrinkable) {
        const reduction = Math.min(equalShare, widths[index]! - floors[index]!);
        widths[index] = roundWidth(widths[index]! - reduction);
        applied += reduction;
        if (widths[index]! > floors[index]! + 0.001) next.push(index);
      }
      remainingShrink -= applied;
      shrinkable = next;
      if (applied <= 0.001) break;
    }

    return { mode: 'compact', widths };
  }

  const activeIndex = tabs.findIndex(({ active }) => active);
  const squareWidths = tabs.map((_, index) => index === activeIndex
    ? SQUARE_ACTIVE_MIN_PX
    : Math.max(height, tabs[index]!.facePx ?? 0));
  const squareMinimum = squareWidths.reduce((sum, width) => sum + width, 0) + gapsTotal;

  if (squareMinimum > available) return { mode: 'scroll', widths: squareWidths };

  const inactiveSquares = squareWidths.reduce((sum, width, index) => sum + (index === activeIndex ? 0 : width), 0);
  if (activeIndex >= 0) {
    const activeWidth = Math.min(
      Math.max(natural[activeIndex]!, SQUARE_ACTIVE_MIN_PX),
      Math.max(SQUARE_ACTIVE_MIN_PX, available - gapsTotal - inactiveSquares),
    );
    squareWidths[activeIndex] = activeWidth;
  }
  return { mode: 'square', widths: squareWidths };
}

/**
 * The long names give room first, down to two words; only if that is not enough the
 * short ones are cut too, then the numbers beside them go. In a narrow strip the long
 * names then give a little more, and the short ones only after them.
 */
function cutLongestFirst(
  widths: readonly number[],
  floors: readonly number[],
  tabs: readonly TabDensityTab[],
  roomPx: number,
): number[] {
  const bonus = tabs.map(({ weight }) => weight === undefined ? 0 : Math.max(0, RECENCY_RANKS - (weight - 1)) * RECENCY_STEP_PX);
  const shortMin = widths.map((width, i) => Math.min(width, Math.max(floors[i]!, TWO_WORDS_PX)));
  const longMin = widths.map((width, i) => width > SHORT_NAME_MAX_PX ? shortMin[i]! : width);
  const allMin = widths.map((width, i) => Math.min(width, floors[i]!));
  const longLeast = widths.map((width, i) => width > SHORT_NAME_MAX_PX ? allMin[i]! : shortMin[i]!);
  let from: readonly number[] = widths;
  for (const to of [longMin, shortMin, longLeast]) {
    if (sum(to) <= roomPx) return commonCut(from, to, bonus, roomPx);
    from = to;
  }
  return commonCut(from, allMin, bonus, roomPx);
}

/**
 * One common cut taken from the widest first, each tab staying between `min`
 * and `max`. Among the tabs that are cut, the more recently used keeps a few px
 * more.
 */
function commonCut(max: readonly number[], min: readonly number[], bonus: readonly number[], roomPx: number): number[] {
  const cutAt = (level: number) => max.map((width, i) => Math.min(width, Math.max(min[i]!, level + bonus[i]!)));
  let low = -Math.max(...bonus);
  let high = Math.max(...max);
  for (let step = 0; step < 32; step += 1) {
    const level = (low + high) / 2;
    if (sum(cutAt(level)) > roomPx) high = level;
    else low = level;
  }
  return cutAt(low).map(roundWidth);
}

function sum(widths: readonly number[]): number {
  return widths.reduce((total, width) => total + width, 0);
}

function roundWidth(width: number): number {
  return Math.round(width * 100) / 100;
}
