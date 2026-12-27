import type { CSSProperties, UIEvent } from 'react';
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

/** The sheet's box: inset from the glass, concentric bottom corners, last row clear of the home indicator. */
export function doorSheetBox(bottomRadius: number): CSSProperties {
  return {
    top: `calc(var(--visible-top) + ${DOOR_SHEET_TOP})`,
    bottom: `calc(var(--visible-bottom) + ${DOOR_SHEET_INSET}px)`,
    left: `max(var(--sal, 0px), ${DOOR_SHEET_INSET}px)`,
    right: `max(var(--sar, 0px), ${DOOR_SHEET_INSET}px)`,
    borderRadius: `${DOOR_SHEET_TOP_RADIUS}px ${DOOR_SHEET_TOP_RADIUS}px ${bottomRadius}px ${bottomRadius}px`,
    paddingBottom: `max(calc(var(--sab, 0px) - ${DOOR_SHEET_INSET}px), 0px)`,
  };
}

/** A door sheet's scroller rests below its header, not under it: at the top
 *  the first row is fully opaque, and the fade under the header appears only
 *  once something has scrolled beneath it (`.edge-fade[data-at-top]`). */
export const atTopAttrs = {
  'data-at-top': '',
  onScroll: (e: UIEvent<HTMLElement>) => e.currentTarget.toggleAttribute('data-at-top', e.currentTarget.scrollTop <= 0),
};
