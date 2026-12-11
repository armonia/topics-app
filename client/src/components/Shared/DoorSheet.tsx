import type { ReactNode, Ref, KeyboardEventHandler, MouseEventHandler, CSSProperties } from 'react';
import { X } from 'lucide-react';
import { DOOR_SHEET_INSET, DOOR_SHEET_TOP, DOOR_SHEET_TOP_RADIUS as TOP_RADIUS, useDoorSheetRadius } from '../../lib/doorSheet';
import { Z_POPOVER } from '../../lib/popoverStyles';
import { SheetGrabber } from './SheetGrabber';

/**
 * THE ONE SHEET OF THE PHONE'S BOTTOM DOORS (Search, Waiting, New).
 *
 * Asked on 09/12: the surfaces opened from the bottom bar were two shapes for
 * the same thing (Search a full-screen page with no row, Waiting a sheet that
 * hugged its content). Every door now opens this frame, so they share:
 *   - the same STARTING HEIGHT: the top is fixed 12px under the status bar,
 *     whatever the content, so switching door never moves the edge;
 *   - the same INSET: one bar step (6px) from the sides and the bottom, as the
 *     bar's own buttons;
 *   - CONCENTRIC CORNERS: the bottom radius is the display's minus the inset,
 *     the same maths as the bar (`lib/safeAreaArc`), so the curves are parallel;
 *   - the same grabber, header (`DoorSheetHeader`) and scrolling body
 *     (`DoorSheetBody`, fading under the header like every other scroller).
 *
 * The geometry lives here only; `e2e/door-sheets.spec.ts` fails if two doors
 * ever diverge.
 */

export interface DoorSheetProps {
  panelRef?: Ref<HTMLDivElement>;
  role?: 'menu' | 'listbox' | 'dialog';
  ariaLabel?: string;
  ariaModal?: boolean;
  testId?: string;
  onKeyDown?: KeyboardEventHandler<HTMLDivElement>;
  onContextMenu?: MouseEventHandler<HTMLDivElement>;
  onClick?: MouseEventHandler<HTMLDivElement>;
  /** Extra attributes the host's contracts read (`data-popover`, …). */
  dataAttrs?: Record<string, string | undefined>;
  children: ReactNode;
}

export function DoorSheet({ panelRef, role = 'dialog', ariaLabel, ariaModal, testId, onKeyDown, onContextMenu, onClick, dataAttrs, children }: DoorSheetProps) {
  const radius = useDoorSheetRadius();
  const style: CSSProperties = {
    zIndex: Z_POPOVER,
    top: DOOR_SHEET_TOP,
    bottom: DOOR_SHEET_INSET,
    left: `max(var(--sal, 0px), ${DOOR_SHEET_INSET}px)`,
    right: `max(var(--sar, 0px), ${DOOR_SHEET_INSET}px)`,
    borderRadius: `${TOP_RADIUS}px ${TOP_RADIUS}px ${radius}px ${radius}px`,
    // The last row clears the home indicator: the band minus the inset already taken.
    paddingBottom: `max(calc(var(--sab, 0px) - ${DOOR_SHEET_INSET}px), 0px)`,
  };
  return (
    <div
      ref={panelRef}
      role={role}
      tabIndex={-1}
      aria-label={ariaLabel}
      aria-modal={ariaModal}
      data-testid={testId}
      data-door-sheet=""
      onKeyDown={onKeyDown}
      onContextMenu={onContextMenu}
      onClick={onClick}
      {...dataAttrs}
      className="native-occlude fixed flex flex-col overflow-hidden glass-surface border border-app-border shadow-lg outline-none overscroll-contain bottom-sheet pt-1.5"
      style={style}
    >
      <SheetGrabber />
      {children}
    </div>
  );
}

/** The header every door sheet wears: title left, actions, a 44px close. */
export function DoorSheetHeader({ title, actions, onClose, closeLabel }: {
  title: ReactNode;
  actions?: ReactNode;
  onClose?: () => void;
  /** Required with `onClose`: the close has no visible word. */
  closeLabel?: string;
}) {
  return (
    <div className="flex flex-shrink-0 items-center gap-1 min-h-11 pl-3.5 pr-1.5 border-b border-app-border" data-door-sheet-header="">
      <h2 className="min-w-0 flex-1 truncate text-body-lg font-semibold text-app-text">{title}</h2>
      {actions}
      {onClose && (
        <button
          type="button"
          onClick={onClose}
          aria-label={closeLabel}
          data-testid="door-sheet-close"
          className="flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-md text-app-text-secondary hover:bg-app-hover hover:text-app-text"
        >
          <X size={20} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

/** The scrolling part: it fades into its edges, like every scroller under chrome. */
export function DoorSheetBody({ children, className = '', bodyRef, role, ariaLabel, testId }: {
  children: ReactNode;
  className?: string;
  bodyRef?: Ref<HTMLDivElement>;
  role?: string;
  ariaLabel?: string;
  testId?: string;
}) {
  return (
    <div ref={bodyRef} role={role} aria-label={ariaLabel} data-testid={testId} className={`edge-fade min-h-0 flex-1 overflow-y-auto overscroll-contain ${className}`}>
      {children}
    </div>
  );
}
