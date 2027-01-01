/**
 * What one tab asks of its strip (LAYOUT-TABS-02, TABSLOT-02). Room is given up in this order: the letters of the name
 * down to the least a name keeps, then the numbers beside it, and never the count of what waits for the person, which
 * is still there when the tab is down to its face.
 */
import type { TabDensityTab } from './tabDensity';
import { fitProjectTab, type ProjectTabKind, type ProjectTabWant } from './projectTabFit';

export interface StripTab extends TabDensityTab {
  paneId: string;
  /** What is written beside its name when there is room. */
  numbers?: readonly ProjectTabWant[];
  /** The width its name is down to before a number leaves. */
  basePx?: number;
}

/** The least a tab keeps for its name, icon and slot. */
const NAME_LEAST_PX = 96;
/** The chip of the questions: glyph, gap and padding, then its figures in the widest font a runner resolves. */
const chipPx = (asked: number) => 27 + 8 * (asked > 99 ? 3 : String(asked).length);
/** Padding, icon and the gap before the chip. */
const FACE_PX = 26;
/** In a squeezed tab: some letters of the name, and the ring that can turn beside the chip. */
const LETTERS_PX = 28;
const RING_PX = 24;

export function stripTab({ paneId, active, namePx, wholePx, numbers = [], asked = 0 }: {
  paneId: string;
  active: boolean;
  /** For its name, up to the width names take before anybody is squeezed; and for all of it. */
  namePx: number;
  wholePx: number;
  numbers?: readonly ProjectTabWant[];
  /** How many questions wait behind it. */
  asked?: number;
}): StripTab {
  const facePx = asked > 0 ? FACE_PX + chipPx(asked) : 0;
  const leastPx = asked > 0 ? facePx + LETTERS_PX + RING_PX : 0;
  const more = numbers.reduce((total, { px }) => total + px, 0);
  const own = Math.max(namePx, leastPx);
  return {
    paneId, active, numbers, facePx, leastPx,
    naturalPx: own + more,
    wholePx: Math.max(own, wholePx) + more,
    basePx: Math.min(own, Math.max(NAME_LEAST_PX, leastPx)),
  };
}

/** What a tab this wide has for its numbers. */
export const numbersRoom = ({ naturalPx, basePx = naturalPx }: StripTab, widthPx: number): number => widthPx - basePx;

export const numbersShown = (tab: StripTab, widthPx: number): ProjectTabKind[] => fitProjectTab(tab.numbers ?? [], numbersRoom(tab, widthPx));
