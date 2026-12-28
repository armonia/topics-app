import { useRef, useState, useLayoutEffect, useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { useDismissable } from '../../hooks/useDismissable';
import { useMenuKeyboard } from '../../hooks/useMenuKeyboard';
import { POPOVER_SURFACE, Z_CONTEXT_MENU, menuWidthCss, menuWidthPx, type MenuWidth } from '@/lib/popoverStyles';
import { LevelFrame } from './LevelFrame';
import { useExitGhost } from '@/lib/exitGhost';
import { computeMenuPosition, placeAtPoint, type AnchorRect } from '@/lib/popoverPosition';
import { toFixed } from '@/lib/fixedFrame';
import { visibleBottom } from '@/lib/onScreenKeyboard';
import { keepSystemMenuOffPanel } from '@/lib/contextMenuOrigin';

/**
 * ContextMenuPortal — the cursor-positioned sibling of `Menu`, for right-click
 * context menus (positioned at an (x, y) point rather than anchored to a trigger
 * rect). It exists because a `position: fixed` menu rendered INLINE is NOT safe:
 * if any ancestor establishes a containing block for fixed descendants (a
 * `transform` / `filter` / `will-change`), the menu is positioned AND clipped
 * relative to that ancestor — which is exactly what happened to the sidebar
 * (TopicTree) menus: the sidebar's FLIP `translateX` made itself the containing
 * block, so a `fixed` context menu got cut off at the sidebar's edge instead of
 * floating over the whole window.
 *
 * Portaling to <body> escapes that trap. This primitive bundles the full design
 * system: portal, viewport placement (measured from the REAL menu, not an
 * estimate, flipped to the other side of the pointer at an edge, and then HELD:
 * an open menu never moves, what arrives late grows it downward and scrolls), `role="menu"` + `.glass-surface`
 * occlusion markers, the `Z_CONTEXT_MENU` token, and the `useDismissable`
 * contract (capture-phase outside-close + Escape + one popover at a time).
 *
 * And the right-click contract (CTXMENU-01): the focus moves into the menu so
 * the arrows walk it, goes back on close to the element that was right-clicked
 * (`lib/contextMenuOrigin`), and a right-click ON the menu does not stack the
 * system menu over it. Route every cursor context menu through here: the rail
 * in `contextMenuSurfaces.test.ts` refuses one that is not.
 */
export interface ContextMenuPortalProps {
  open: boolean;
  /** Viewport cursor coordinates (e.g. from the contextmenu event). */
  x: number;
  y: number;
  onClose: () => void;
  children: React.ReactNode;
  /** A role of the one scale (`MENU_WIDTH`, default 'menu'). */
  width?: MenuWidth;
  /** Extra classes on the menu card. */
  className?: string;
  /** Extra nodes that count as "inside" for dismissal (nested panels). */
  extraRefs?: Array<React.RefObject<HTMLElement | null>>;
  /**
   * false = aprendosi NON chiude gli altri popover.
   *
   * Serve al menu di riga aperto DENTRO un popover già aperto (la tendina dei
   * rami in `BranchList`): il registro «un popover alla volta» riconosce un
   * figlio dal suo trigger, e il trigger di un menu al cursore è il pannello
   * stesso — che sta in un portal su `<body>`, quindi fuori dal genitore. Senza
   * questa uscita il menu chiudeva la tendina che lo ospita e moriva con lei:
   * il gesto «tieni premuto» faceva sparire tutto invece di aprire il menu.
   */
  exclusive?: boolean;
  /** `data-testid` on the panel, for the surfaces whose tests already name it. */
  testId?: string;
  /** Accessible name of the menu. */
  ariaLabel?: string;
  /**
   * Open UNDER this box instead of at the pointer, flipping above it at the
   * bottom edge: the tab menu opens under the tab whichever pixel of it was
   * right-clicked, like a dropdown. `x`/`y` are then only the first frame's
   * guess.
   */
  anchor?: AnchorRect;
  /**
   * Keep the menu's own gestures inside it. A portal bubbles to its REACT
   * parent, not to `<body>`: a menu mounted under the object it belongs to
   * (a card, a row, a notification) would hand every click on an item to the
   * object's `onClick` too, and every key to its `onKeyDown`, so «Copy link»
   * also opened the card. With `contain` a click, a key, a pointer or a touch
   * that starts in the menu stops at the menu (`ObjectMenu` sets it).
   */
  contain?: boolean;
}

const MARGIN = 8;

const stop = (e: React.SyntheticEvent) => e.stopPropagation();

export function ContextMenuPortal({ open, x, y, onClose, children, width = 'menu', className = '', extraRefs, exclusive = true, testId, ariaLabel, anchor, contain = false }: ContextMenuPortalProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; room: number } | null>(null);
  // A level that stepped inside (the phone) is another panel in this one's place: the height kept for the rows would
  // show a strip of it. It rises as far as it needs, and the rows come back where they were.
  const [covered, setCovered] = useState(false);
  const [levelTop, setLevelTop] = useState<number | null>(null);

  // The trigger of a cursor menu is the element that was right-clicked: it is
  // not in `refs`, `useDismissable` takes it from `lib/contextMenuOrigin`.
  useDismissable({ open, onClose, refs: [menuRef, ...(extraRefs ?? [])], exclusive });
  useExitGhost(menuRef, open);

  // The anchor as four numbers, so a caller that rebuilds the object on every
  // render does not re-place the menu on every render.
  const aTop = anchor?.top;
  const aRight = anchor?.right;
  const aBottom = anchor?.bottom;
  const aLeft = anchor?.left;
  const place = useCallback(() => {
    const el = menuRef.current;
    if (!el) return;
    // Measured at the left edge of the window, then put back: where it stands a
    // panel wider than the room beside it could be squeezed by that room.
    // `getBoundingClientRect` and `Math.ceil` instead of `offsetWidth`, which
    // rounds 161.4 down and places the menu 0.4px over the pointer.
    // And without the ceiling of its last position, so a resize of the window
    // finds its real height.
    const { left, maxHeight } = el.style;
    el.style.left = '0px';
    el.style.maxHeight = `${window.innerHeight - MARGIN * 2}px`;
    const rect = el.getBoundingClientRect();
    el.style.left = left;
    el.style.maxHeight = maxHeight;
    const size = { width: Math.ceil(rect.width) || menuWidthPx(width), height: Math.ceil(rect.height) };
    const at = aTop !== undefined && aRight !== undefined && aBottom !== undefined && aLeft !== undefined
      ? computeMenuPosition({ top: aTop, right: aRight, bottom: aBottom, left: aLeft }, size, { margin: MARGIN })
      : placeAtPoint({ x, y }, size, { margin: MARGIN });
    const next = toFixed({ top: at.top, left: at.left });
    // Opened upward it ends at the pointer (or the anchor), and goes on ending
    // there: grown past it, a late row would slide under the pointer.
    const upward = at.top + size.height <= (aTop ?? y);
    const room = upward ? size.height : visibleBottom() - MARGIN - at.top;
    setPos((prev) => (prev && prev.left === next.left && prev.top === next.top && prev.room === room ? prev : { ...next, room }));
  }, [x, y, width, aTop, aRight, aBottom, aLeft]);

  // Measure the real menu and place it BEFORE paint, so it never spills
  // off-screen and never flashes at the raw cursor point. ONCE: rows that arrive
  // late (a limit read from the server, the default profile) do not move it, or
  // the row about to be clicked leaves from under the pointer. It grows down to
  // its limit (`room`) and scrolls inside from there. Only the window
  // changing size places it again.
  useLayoutEffect(() => {
    // Clear the measured position on close so the next open re-measures from
    // scratch (no flash at the previous menu's spot).
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (!open) { setPos(null); return; }
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [open, place]);

  const placedTop = pos?.top;
  useLayoutEffect(() => {
    const el = menuRef.current;
    const level = el?.querySelector('[data-level="inside"]');
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the level's height exists only once it is drawn, and the panel must move before the paint
    if (!open || !covered || placedTop === undefined || !el || !level) { setLevelTop(null); return; }
    const fit = () => setLevelTop(Math.max(MARGIN, Math.min(placedTop, window.innerHeight - MARGIN - (el.scrollHeight + el.offsetHeight - el.clientHeight))));
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(level);
    window.addEventListener('resize', fit);
    return () => { observer.disconnect(); window.removeEventListener('resize', fit); };
  }, [open, covered, placedTop]);

  // The focus goes INTO the menu once it is placed (a hidden element refuses
  // `focus()`), so Arrow/Home/End walk its items and Esc has somewhere to come
  // from. Not when something inside already took it (a rename field focuses
  // itself), and only once per open: `placed` flips from false exactly once.
  const placed = pos !== null;
  useEffect(() => {
    if (!open || !placed) return;
    const el = menuRef.current;
    if (el && !el.contains(document.activeElement)) el.focus({ preventScroll: true });
  }, [open, placed]);

  const onKeyDown = useMenuKeyboard({ panelRef: menuRef });

  if (!open) return null;

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      tabIndex={-1}
      aria-label={ariaLabel}
      data-testid={testId}
      className={`fixed ${POPOVER_SURFACE} wrap-break-word outline-none ${className}`}
      style={{
        left: pos?.left ?? x,
        top: levelTop ?? pos?.top ?? y,
        width: menuWidthCss(width),
        // Un tetto e lo scroll: senza, un menu più alto della finestra si
        // incolla a `top: MARGIN` e il resto esce sotto, irraggiungibile — il
        // clamp da solo sposta il problema, non lo toglie. Con nove voci a
        // bersaglio touch (45px l'una) bastano 380px di finestra.
        maxHeight: levelTop !== null ? `calc(100vh - ${levelTop + MARGIN}px)` : pos ? `${pos.room}px` : `calc(100vh - ${MARGIN * 2}px)`,
        overflowY: 'auto',
        overflowX: 'hidden',
        overscrollBehavior: 'contain',
        zIndex: Z_CONTEXT_MENU,
        // Hidden for the one pre-measure pass so it never flashes unclamped.
        visibility: pos ? 'visible' : 'hidden',
      }}
      onKeyDown={(e) => { onKeyDown(e); if (contain) e.stopPropagation(); }}
      onMouseDown={(e) => e.stopPropagation()}
      onContextMenu={keepSystemMenuOffPanel}
      onClick={contain ? stop : undefined}
      onDoubleClick={contain ? stop : undefined}
      onPointerDown={contain ? stop : undefined}
      onTouchStart={contain ? stop : undefined}
      onTouchEnd={contain ? stop : undefined}
    >
      <LevelFrame width={width} onCovered={setCovered}>{children}</LevelFrame>
    </div>,
    document.body,
  );
}
