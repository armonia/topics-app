import { useMobile } from '../hooks/useMobile';
import { raggioSchermo } from './safeAreaArc';
import { MOBILE_BAR_STEP } from './selectionStyles';

/** The geometry of `components/Shared/DoorSheet`, the phone's bottom doors' one sheet. */

/** The air between the sheet and the glass: the bar's step. */
export const DOOR_SHEET_INSET = MOBILE_BAR_STEP;
/** The top corners, where no glass curve reaches (`rounded-xl`). */
export const DOOR_SHEET_TOP_RADIUS = 12;
/** Where the sheet starts: 12px under the status bar, 3rem where there is none. */
export const DOOR_SHEET_TOP = 'max(3rem, calc(var(--sat, 0px) + 12px))';

/** The bottom radius, concentric with the display at `DOOR_SHEET_INSET`. */
export function useDoorSheetRadius(): number {
  const { safeAreaInsets } = useMobile();
  const declared = typeof document === 'undefined'
    ? NaN
    : parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--screen-corner-radius'));
  const screenSize = typeof window === 'undefined' ? undefined : { width: window.screen.width, height: window.screen.height };
  const display = raggioSchermo(safeAreaInsets.bottom, declared, screenSize);
  return Math.max(DOOR_SHEET_TOP_RADIUS, display - DOOR_SHEET_INSET);
}
