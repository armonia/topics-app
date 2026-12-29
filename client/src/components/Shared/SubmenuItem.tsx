import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { PageRowsContext, usePageRows } from './rowLook';
import { ChevronRight } from 'lucide-react';
import { Menu } from './Menu';
import { useMobile } from '../../hooks/useMobile';
import { menuRowClass } from '../Sidebar/menuRow';
import { isTypingSurface } from '../../hooks/useMenuKeyboard';
import { LevelCloseContext } from './levelClose';
import { LevelFrameContext } from './levelFrameContext';
import { InsideLevel } from './InsideLevel';
import { menuWidthPx, type MenuWidth } from '../../lib/popoverStyles';
import { fitsBeside } from '../../lib/popoverPosition';
import { distanceToPanel, inSafeTriangle } from '../../lib/safeTriangle';

/**
 * SubmenuItem: a menu row that opens a SECOND level beside itself.
 *
 * It is a row plus a `Menu`, nothing more, and that is the point. The nested
 * levels of the profile menu were accordions: a chevron rotating 90 degrees
 * and a list unfolding IN the same panel, which pushes every row below it
 * down and turns a two-level menu into a scrolling column. A submenu keeps
 * the host intact and opens its level where the eye already is, on the row.
 *
 * Everything that makes it behave comes from the primitive, for free:
 *   - `side="right"` places it beside the row, top edges aligned, flipping to
 *     the left edge when the right would clip (`computeMenuPosition`);
 *   - `exclusive={false}` registers it as a sub-surface, so opening it does
 *     not evict the host and a pointer on it counts as "inside" for the host
 *     (`popoverRegistry.subSurfaceNodes`);
 *   - its trigger lives inside the host panel, so the registry knows it as a
 *     CHILD: Escape closes the submenu first, one level per press
 *     (`popoverRegistry.descendantPopoverNodes`);
 *   - the portal, the glass surface, `role="menu"` (`dialog` for a form level;
 *     either lifts it over a native browser pane), the mobile bottom sheet and the z layer.
 *
 * WHERE IT DOES NOT FIT BESIDE, IT STEPS INSIDE. In a narrow window and on the
 * phone the level takes the place of the panel's rows (`LevelFrame`), in the
 * same width, with «‹ Title» on top as the visible way back.
 *
 * Keyboard: ArrowRight or Enter/Space on the row opens the level and moves
 * focus into it; ArrowLeft and Escape go back ONE level and hand the focus to
 * the row it was opened from. Pointer: hovering the row with a mouse opens it,
 * and leaving both the row and the level closes it after a short grace. On the
 * way from the row to the level the pointer crosses other rows: while it stays
 * in the safe triangle (`lib/safeTriangle`) none of them takes over. Touch and
 * pen get the click only.
 *
 * A CLICK PINS THE LEVEL. Hover-open and hover-close is right for a level you
 * are passing through; it is wrong for one you went to READ (the performance
 * numbers, the version, an agent list that updates while you watch): the
 * pointer drifting one row away took the panel with it. So a level opened by
 * an explicit gesture (click, ArrowRight) stays until something explicit
 * closes it: Escape, a press outside, or another level opening at the same
 * depth. A level opened by hover alone still closes on hover-out.
 *
 * USING A LEVEL PINS IT TOO. A press or a key inside a level opened by hover
 * is the same decision as the click on its row: the level now holds a form
 * half filled, or has asked a question. Left unpinned, the pointer drifting
 * off it threw the typed key away, and a confirmation (portalled outside the
 * level's React tree, so moving onto it is a `pointerleave`) closed the level
 * before it could be answered.
 *
 * ONE LEVEL PER DEPTH. Pinning without this rule leaves two panels side by
 * side, both claiming to belong to the same host. Every level provides its own
 * registry to whatever it contains, so "siblings" means the rows of ONE panel
 * and a nested level never evicts the level it opened from.
 */

/** The open level among the rows of ONE panel: opening a sibling closes it.
 *  An API and not a mutable field, because a value handed out by a context is
 *  read-only by contract (and the compiler enforces it): the state lives in
 *  the closure, the rows only claim and release it. */
interface SiblingSlot {
  claim: (token: object, close: () => void) => void;
  release: (token: object) => void;
  /** The pointer is on its way to the level of `token` (null: no longer). */
  aim: (token: object, on: boolean) => void;
  /** Is it on its way to a level that is not this row's? */
  aimedElsewhere: (token: object) => boolean;
}

function createSiblingSlot(): SiblingSlot {
  let owner: object | null = null;
  let closeOwner: (() => void) | null = null;
  let aimed: object | null = null;
  return {
    aim(token, on) {
      if (on) aimed = token;
      else if (aimed === token) aimed = null;
    },
    aimedElsewhere: (token) => aimed !== null && aimed !== token,
    claim(token, close) {
      if (owner && owner !== token) closeOwner?.();
      owner = token;
      closeOwner = close;
    },
    release(token) {
      if (owner === token) {
        owner = null;
        closeOwner = null;
      }
    },
  };
}

const SiblingContext = createContext<SiblingSlot>(createSiblingSlot());

/**
 * WHO OWNS THE LEVELS, when the host is not a `Menu`.
 *
 * A level is portalled to <body>, so to a host that closes on a press outside
 * its own panel (the tab sheet, `TabSheet`) a click inside the level is a click
 * outside: the sheet closed and took the level, and the row that was clicked,
 * with it before the click landed. Measured on the graft probe of
 * `tab-menu-unico` (task 0.1). The host names itself here, and every level
 * below it, at any depth, carries the mark as `data-popover-owner`, which is
 * the question such a host already asks of the popovers it opens.
 */
const OwnerContext = createContext<string | undefined>(undefined);

export function SubmenuOwnerProvider({ owner, children }: { owner: string; children: React.ReactNode }) {
  return <OwnerContext.Provider value={owner}>{children}</OwnerContext.Provider>;
}

/** A lucide icon, or anything with the same two props. */
type Glyph = React.ComponentType<{ size?: number; className?: string }>;

export interface SubmenuItemProps {
  label: string;
  /** The rows of the second level. */
  children: React.ReactNode;
  icon?: Glyph;
  /** What the row says with the level closed: a count, a badge. */
  tail?: React.ReactNode;
  /** `data-testid` on the trigger row. The panel gets `${testId}-menu`. */
  testId?: string;
  /** Accessible name of the level (`aria-label` on its panel). Defaults to `label`. */
  ariaLabel?: string;
  /** The level's width role. Unset, it is the host's: a menu keeps one width
   *  through all of its levels. Set only for a level of another kind, a form
   *  or a panel of data opened from a list of commands. */
  width?: MenuWidth;
  /** Extra class names on the level's panel. */
  className?: string;
  /** Extra class names on the trigger row. */
  rowClassName?: string;
  /** Told whenever the level opens or closes: for a host that has to suppress
   *  something else while it is up (the updater toast, over the version). */
  onOpenChange?: (open: boolean) => void;
  /** Open, and pinned, right after mounting: as if it had been clicked. For a
   *  host asked to land on this level (`lib/openUserMenu`). */
  defaultOpen?: boolean;
  /** The level's role. 'dialog' for a level that holds a FORM: a text field
   *  inside role=menu is announced as a menu item and has no business there.
   *  The panel keeps `Menu`'s keyboard and dismissal either way. */
  levelRole?: 'menu' | 'dialog';
  /** The content draws its own way back when the level steps inside its host
   *  (`LevelInsideContext`), so the «‹ Title» row is not drawn over it. */
  ownBack?: boolean;
}

/**
 * How long the pointer may be outside both the row and the level before the
 * level closes. Long enough to cross the gap diagonally, short enough that
 * moving to a sibling row does not leave a stale level on screen.
 */
const HOVER_GRACE_MS = 150;

/**
 * How long the pointer must REST on the row before hover alone opens the
 * level. Without it every row the mouse crosses on its way somewhere else
 * opens a panel and closes it again, which is a menu that flickers while you
 * are only travelling through it; and it made the open depend on a race
 * between the hover and the click that follows it. A click never waits.
 */
const HOVER_OPEN_MS = 100;

/**
 * How long the pointer may stand still, or stop getting closer, inside the safe
 * triangle before it counts as resting on the row it stopped over.
 */
const AIM_MS = 300;

export function SubmenuItem({
  label,
  children,
  icon: Icon,
  tail,
  testId,
  ariaLabel,
  width,
  className = '',
  rowClassName = '',
  onOpenChange,
  defaultOpen = false,
  levelRole = 'menu',
  ownBack = false,
}: SubmenuItemProps) {
  const onPage = usePageRows() !== null;
  const { isMobile } = useMobile();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const levelRef = useRef<HTMLDivElement>(null);
  // Null while closed; decided on opening, by the room beside the row.
  const [place, setPlace] = useState<'beside' | 'inside' | null>(null);
  const open = place !== null;
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Opened on purpose, so hover-out must not take it away.
  const pinned = useRef(false);
  const siblings = useContext(SiblingContext);
  const frame = useContext(LevelFrameContext);
  const { enter, leave } = frame;
  const levelWidth = width ?? frame.width;
  const owner = useContext(OwnerContext);
  // Opened from the keyboard, the focus lands on the level's first row, not on
  // its container: the next key is a choice, not a step into the list.
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  // Who this row is, for the slot it competes in: an identity, created once.
  const token = useMemo(() => ({}), []);
  // The slot THIS level hands to its own rows, so a nested level registers
  // with its host and not with its host's host.
  const nested = useMemo(() => createSiblingSlot(), []);

  const cancelClose = useCallback(() => {
    if (closeTimer.current !== null) {
      clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }, []);
  const cancelHoverOpen = useCallback(() => {
    if (openTimer.current !== null) {
      clearTimeout(openTimer.current);
      openTimer.current = null;
    }
  }, []);
  // Stops watching the pointer on its way from the row to the level.
  const endAim = useRef<(() => void) | null>(null);
  const cancelAim = useCallback(() => {
    endAim.current?.();
    endAim.current = null;
  }, []);
  const close = useCallback(() => {
    cancelClose();
    cancelHoverOpen();
    cancelAim();
    pinned.current = false;
    siblings.release(token);
    // With the row's own commit: the focus goes back to it on close, and a
    // covered row refuses it.
    leave(token);
    setPlace(null);
  }, [cancelAim, cancelClose, cancelHoverOpen, leave, siblings, token]);

  const scheduleClose = useCallback((after = HOVER_GRACE_MS) => {
    cancelClose();
    closeTimer.current = setTimeout(() => {
      closeTimer.current = null;
      if (!pinned.current) close();
    }, after);
  }, [cancelClose, close]);

  const besideFits = useCallback(() => {
    const row = triggerRef.current;
    return !isMobile && !!row && fitsBeside(row.getBoundingClientRect(), menuWidthPx(levelWidth));
  }, [isMobile, levelWidth]);

  const openLevel = useCallback((pin: boolean, fromKeyboard = false) => {
    cancelClose();
    cancelHoverOpen();
    if (pin) pinned.current = true;
    setKeyboardOpen(fromKeyboard);
    siblings.claim(token, close);
    if (besideFits()) {
      setPlace('beside');
    } else {
      enter(token);
      setPlace('inside');
    }
  }, [besideFits, cancelClose, cancelHoverOpen, close, enter, siblings, token]);

  useEffect(() => () => {
    cancelClose();
    cancelHoverOpen();
    cancelAim();
    siblings.release(token);
    leave(token);
  }, [cancelAim, cancelClose, cancelHoverOpen, leave, siblings, token]);

  useEffect(() => { onOpenChange?.(open); }, [open, onOpenChange]);

  // A level asked for on mount opens one task later, as a click would: the
  // host panel registers as an open popover in the same commit, and a level
  // registered BEFORE it would be evicted by the host's "one at a time" rule.
  // Once per request: `openLevel` changes with the window's shape, and a level
  // the person closed must not come back for that.
  const openedByHost = useRef(false);
  useEffect(() => {
    if (!defaultOpen) openedByHost.current = false;
    if (!defaultOpen || openedByHost.current) return;
    const timer = setTimeout(() => { openedByHost.current = true; openLevel(true); }, 0);
    return () => clearTimeout(timer);
  }, [defaultOpen, openLevel]);

  // Hover opens with a MOUSE only: a finger that lands on the row is a tap,
  // and a level that opened on touch-down would be a level nobody asked for
  // if the finger was only scrolling past. Touch and pen wait for the click.
  //
  // And NEVER WHERE THE LEVEL STEPS INSIDE, mouse or not: replacing the rows
  // under a pointer that is only passing would take away what it was going to.
  // It also covers the bottom sheet, which rises right under a resting pointer.
  //
  // And only on a MOVE, never on enter alone: rows slide under a resting
  // pointer (the browser pane publishes one late and pushes the others down)
  // and the engine fires `pointerenter` with no gesture behind it. That swapped
  // the level a click had opened for the one of the row that arrived there.
  const hoverOpen = () => {
    // Crossed on the way to the level of another row: wait for the verdict.
    if (siblings.aimedElsewhere(token)) {
      openTimer.current = setTimeout(hoverOpen, HOVER_OPEN_MS);
      return;
    }
    openTimer.current = null;
    openLevel(false);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    cancelClose();
    cancelAim();
    if (e.pointerType !== 'mouse') return;
    if (open || openTimer.current !== null || !besideFits()) return;
    openTimer.current = setTimeout(hoverOpen, HOVER_OPEN_MS);
  };

  /** Follow the pointer from the row to the level, until it gets there, gives
   *  up, or stops. */
  const aimAtLevel = (from: { x: number; y: number }) => {
    cancelAim();
    const panel = () => levelRef.current?.closest('[data-popover]')?.getBoundingClientRect();
    const first = panel();
    if (!first) { scheduleClose(); return; }
    let nearest = distanceToPanel(from, first);
    const giveUp = (after?: number) => { cancelAim(); scheduleClose(after); };
    let timer = setTimeout(() => giveUp(0), AIM_MS);
    const onMove = (e: PointerEvent) => {
      const box = panel();
      const at = { x: e.clientX, y: e.clientY };
      if (!box || !inSafeTriangle(from, at, box)) { giveUp(); return; }
      const distance = distanceToPanel(at, box);
      if (distance >= nearest) return;
      nearest = distance;
      clearTimeout(timer);
      timer = setTimeout(() => giveUp(0), AIM_MS);
    };
    document.addEventListener('pointermove', onMove);
    siblings.aim(token, true);
    endAim.current = () => {
      clearTimeout(timer);
      document.removeEventListener('pointermove', onMove);
      siblings.aim(token, false);
    };
  };
  const onRowLeave = (e: React.PointerEvent) => {
    if (e.pointerType !== 'mouse' || place === 'inside') return;
    cancelHoverOpen();
    if (open) aimAtLevel({ x: e.clientX, y: e.clientY });
  };
  const onLevelEnter = () => { cancelClose(); cancelAim(); };
  const onLevelLeave = (e: React.PointerEvent) => {
    if (e.pointerType === 'mouse') scheduleClose();
  };

  // See «using a level pins it too» above.
  const pin = () => { pinned.current = true; };

  const onTriggerKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      e.stopPropagation();
      openLevel(true, true);
    }
  };

  // The level is a React CHILD of the host panel even though its DOM lives in
  // a portal, so its keydowns bubble up the React tree into the host's
  // `useMenuKeyboard`: an ArrowDown inside the level would ALSO move the
  // host's roving focus. The boundary stops that, and it is where ArrowLeft
  // means "one level up". Escape is not handled here: the dismissal contract
  // listens on the document and already closes the child first.
  //
  // NOT FROM A FIELD. A level can hold a form (an API key, a URL): there the
  // left arrow moves the caret, and closing the level under it would throw the
  // half-typed value away. The empty search of a list has no caret to move and
  // nothing to lose, and it holds the focus from the start: there it goes back.
  const onLevelKeyDown = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    pinned.current = true;
    const emptySearch = levelRole === 'menu' && (e.target as HTMLInputElement).value === '';
    if (e.key === 'ArrowLeft' && (emptySearch || !isTypingSurface(e.target))) {
      e.preventDefault();
      close();
    }
  };

  const content = (
    <SiblingContext.Provider value={nested}>
      <LevelCloseContext.Provider value={close}>
        <PageRowsContext.Provider value={null}>{children}</PageRowsContext.Provider>
      </LevelCloseContext.Provider>
    </SiblingContext.Provider>
  );

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        // On the Settings page the row is in no menu: a button that opens one.
        role={onPage ? undefined : 'menuitem'}
        aria-haspopup={levelRole}
        aria-expanded={open}
        data-testid={testId}
        // OPEN, never toggle: with a mouse the hover has already opened the
        // level by the time the click lands, and a toggle would close what the
        // user is trying to reach. Closing is the job of the leave grace,
        // ArrowLeft, Escape and the outside press.
        // `detail === 0` is a click made by Enter or Space.
        onClick={(e) => openLevel(true, e.detail === 0)}
        onPointerMove={onPointerMove}
        onPointerLeave={onRowLeave}
        onKeyDown={onTriggerKeyDown}
        className={`${menuRowClass(isMobile)} ${rowClassName}`}
      >
        {Icon && <Icon size={14} className="flex-shrink-0" />}
        <span className="min-w-0 flex-1 truncate text-left">{label}</span>
        {tail}
        <ChevronRight size={14} className="flex-shrink-0 text-app-text-tertiary" />
      </button>
      {/* `display: contents` so the boundary adds no box to the host's rows;
          the level itself is portalled, to <body> or to the host's frame. */}
      <span style={{ display: 'contents' }} onKeyDown={onLevelKeyDown}>
        {place === 'inside' && frame.slot ? createPortal(
          <InsideLevel
            title={label}
            role={levelRole}
            width={frame.width}
            triggerRef={triggerRef}
            hostRefs={frame.hosts}
            focusFirst={keyboardOpen}
            quietFocus={!isMobile}
            showBack={!ownBack}
            className={className}
            ariaLabel={ariaLabel ?? label}
            testId={testId ? `${testId}-menu` : undefined}
            onClose={close}
          >
            {content}
          </InsideLevel>,
          frame.slot,
        ) : (
          <Menu
            // A row in no panel (the Settings page) has no frame to step into: its level is
            // the menu itself, which on a phone is a sheet.
            open={place === 'beside' || (place === 'inside' && !frame.slot)}
            anchorRef={triggerRef}
            onClose={close}
            side="right"
            role={levelRole}
            exclusive={false}
            owner={owner}
            hostRefs={frame.hosts}
            restoreToAnchor
            initialFocus={keyboardOpen ? 'first' : 'panel'}
            width={levelWidth}
            className={className}
            ariaLabel={ariaLabel ?? label}
            testId={testId ? `${testId}-menu` : undefined}
          >
            <div ref={levelRef} onPointerEnter={onLevelEnter} onPointerLeave={onLevelLeave} onPointerDown={pin}>
              {content}
            </div>
          </Menu>
        )}
      </span>
    </>
  );
}
