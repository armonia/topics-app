import { visibleBottom } from './onScreenKeyboard';
import { POPOVER_MARGIN } from './popoverStyles';

/**
 * popoverPosition — ONE viewport-aware placement function for every anchored
 * menu / dropdown / popover. Generalised from the old add menu's `computeAnchor` (the
 * one call-site that already did clamp + flip correctly) so the rest stop
 * hand-rolling half of it: `DropdownPortal` had no flip (menus clipped at the
 * bottom edge), and ContextMenu / FileExplorer / GitChanges each re-derived a
 * slightly different clamp. Pure + viewport-injectable so it unit-tests without a DOM.
 */

/** The trigger's viewport-relative box (a DOMRect works as-is). */
export interface AnchorRect {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface MenuSize {
  width: number;
  height: number;
}

export interface ComputeMenuPositionOpts {
  /** Which trigger edge the menu's matching edge aligns to (default 'left'). */
  align?: 'left' | 'right';
  /**
   * Which side of the trigger the menu opens on (default 'bottom').
   *
   * 'bottom' is the dropdown: below the trigger, flipping above. 'right' is the
   * SUBMENU: beside the trigger with its top on the trigger's top, flipping to
   * the left edge when the right one would clip. `align` is a 'bottom' concept
   * and is ignored on 'right'.
   * 'top' is the dropdown of a control at the foot of its pane (the composer):
   * above whenever there is a usable height there (`maxHeight` is its ceiling,
   * and the panel scrolls), otherwise the same choice 'bottom' makes.
   */
  side?: 'bottom' | 'right' | 'top';
  /** Gap in px between the trigger and the menu (default 4). */
  gap?: number;
  /** Viewport inset the menu must stay within (default 8). */
  margin?: number;
  /**
   * Altezza minima che il menu deve avere comunque, anche quando lo spazio
   * calcolato è meno (default 160). Sotto, il menu scorre invece di sparire:
   * un tetto di 21px non è un menu, è una fessura.
   */
  minHeight?: number;
  /** Override the viewport (defaults to window.inner*). Injected in tests. */
  viewportWidth?: number;
  viewportHeight?: number;
}

export interface MenuPosition {
  top: number;
  left: number;
  /** Which way the menu ended up opening — useful for transform-origin / arrows. */
  placement: 'below' | 'above';
  /**
   * Quanto può essere ALTO il menu, in px, restando dentro la finestra.
   *
   * Sta qui e non nei call-site perché senza di lui il flip non basta: con 88px
   * sotto il trigger e 100px sopra, ribaltare sceglie il lato meno peggio e
   * taglia lo stesso. È la metà mancante — misurata sul difetto vero: le due
   * tendine dei rami ricavavano il tetto dallo spazio SOTTO il bottone, e con
   * le sezioni della barra collassate sotto restavano 33px, cioè maxHeight 21
   * contro un'intestazione di lista da 24,5 → ZERO righe visibili.
   *
   * Il valore è lo spazio del lato scelto, mai sotto `minHeight`: sotto quella
   * soglia un menu non mostra niente e tanto vale farlo scorrere.
   */
  maxHeight: number;
}

/**
 * Place `menu` next to `anchor`, clamped inside the viewport, flipping above the
 * trigger when it would clip the bottom edge. Returns fixed-position coords
 * (top/left) since every popover in the app renders in a `position: fixed` portal.
 */
export function computeMenuPosition(
  anchor: AnchorRect,
  menu: MenuSize,
  opts: ComputeMenuPositionOpts = {},
): MenuPosition {
  const { align = 'left', side = 'bottom', gap = 4, margin = 8, minHeight = 160 } = opts;
  const vw = opts.viewportWidth ?? (typeof window !== 'undefined' ? window.innerWidth : 0);
  const vh = opts.viewportHeight ?? (typeof window !== 'undefined' ? visibleBottom() : 0);

  if (side === 'right') return placeBeside(anchor, menu, { vw, vh, gap, margin, minHeight });

  // Horizontal: align the menu's left edge to the trigger's left, or its right
  // edge to the trigger's right, then clamp so it never overflows either side.
  let left = align === 'right' ? anchor.right - menu.width : anchor.left;
  const maxLeft = vw - menu.width - margin;
  // When the menu is wider than the viewport, prefer showing its left edge.
  left = maxLeft >= margin ? Math.max(margin, Math.min(left, maxLeft)) : margin;

  // Vertical: open below when it fits; otherwise on the side with more room.
  // Placement, top and ceiling all come from that ONE side: when the panel fit
  // nowhere, `top` used to go above while the ceiling came from the roomier
  // side, below, so a composer in the middle of an empty chat opened a panel
  // over its own trigger (model selector revision 2026-10-04, §4.2).
  const spaceBelow = vh - margin - (anchor.bottom + gap);
  const spaceAbove = anchor.top - gap - margin;
  const fitsBelow = menu.height <= spaceBelow;
  const below = side === 'top' && (menu.height <= spaceAbove || spaceAbove >= minHeight) ? false : fitsBelow || (menu.height > spaceAbove && spaceBelow > spaceAbove);
  const top = below ? anchor.bottom + gap : Math.max(margin, anchor.top - Math.min(menu.height, spaceAbove) - gap);

  const space = below ? spaceBelow : spaceAbove;
  const maxHeight = Math.max(minHeight, Math.min(space, vh - margin * 2));

  return { top, left, placement: below ? 'below' : 'above', maxHeight };
}

/**
 * Place a panel: `computeMenuPosition`, plus what to do when `menu` (its natural size) fits on neither side.
 *
 * It keeps its height and slides into the window. Only with `cuts` it is cut to the room on its side and scrolls: over
 * an on-screen keyboard, where uncut it ran down over its own trigger and under the keys, above a control at the foot
 * of its pane, which it cannot slide over, and for a list hung under a bar in use (`shrinks` of the `Menu`, the
 * branches and the commits). Nowhere else: two panels size their own body (the model selector, the
 * changes of a card), and a second ceiling pushed their foot, or the file they had scrolled to, out of sight.
 * `maxHeight` is null when the panel is not cut.
 */
export function placePanel(
  anchor: AnchorRect,
  menu: MenuSize,
  opts: ComputeMenuPositionOpts & { cuts?: boolean } = {},
): { top: number; left: number; maxHeight: number | null } {
  const margin = opts.margin ?? 8;
  const vh = opts.viewportHeight ?? visibleBottom();
  // The floor is two rows under a finger, not the picker's 160: between the
  // composer and an iPad's keyboard 142 px are left, and 160 covered the button.
  const next = computeMenuPosition(anchor, menu, { minHeight: 96, ...opts, viewportHeight: vh });
  const maxHeight = opts.cuts && opts.side !== 'right' && menu.height > next.maxHeight ? next.maxHeight : null;
  const height = maxHeight ?? menu.height;
  const runsOffBottom = next.placement === 'below' && next.top + height > vh - margin;
  return { top: runsOffBottom ? Math.max(margin, vh - margin - height) : next.top, left: next.left, maxHeight };
}

/**
 * The height a panel would have with no cut, read while `cut` (the ceiling put on it, or null) may be holding it.
 *
 * A cut panel is not judged by its content alone. A list inside that gives way makes `scroll` equal to the cut: the
 * panel "fits", the cut goes, it grows back and is cut again, for ever. A height with a fraction, rounded by
 * `scrollHeight`, does the same. So the height last seen `whole` holds, and only a panel standing below its ceiling
 * (its content got shorter) is measured anew.
 */
export function naturalHeight(
  seen: { height: number; scroll: number },
  cut: number | null,
  whole: { height: number; max: number },
): number {
  if (cut === null || seen.height < cut - 1) return seen.height;
  return Math.min(whole.max, Math.max(whole.height, seen.scroll));
}

/**
 * Is there room for a level `width` px wide on either side of `row`? The same
 * sum `placeBeside` makes, asked BEFORE opening: with no room the level steps
 * inside its host instead of being clamped over it.
 */
export function fitsBeside(row: AnchorRect, width: number, viewportWidth = window.innerWidth, gap = 4, margin = 8): boolean {
  return width <= viewportWidth - margin - (row.right + gap) || width <= row.left - gap - margin;
}

/**
 * The submenu placement: beside the trigger, top edges aligned.
 *
 * Horizontally it prefers the right of the trigger and flips to the left when
 * the right would clip; when neither side has room it takes the roomier one
 * and clamps, which is the same "least bad side" rule the vertical flip uses.
 * Vertically nothing flips: a submenu that fits keeps its top on the trigger's
 * top, and one that would clip the bottom edge is pushed up only as far as
 * needed. `maxHeight` is the room from the chosen top down to the bottom
 * margin, floored at `minHeight` so a long submenu scrolls instead of
 * vanishing into a slit.
 */
function placeBeside(
  anchor: AnchorRect,
  menu: MenuSize,
  { vw, vh, gap, margin, minHeight }: { vw: number; vh: number; gap: number; margin: number; minHeight: number },
): MenuPosition {
  const spaceRight = vw - margin - (anchor.right + gap);
  const spaceLeft = anchor.left - gap - margin;
  const fitsRight = menu.width <= spaceRight;
  const fitsLeft = menu.width <= spaceLeft;
  const openRight = fitsRight || (!fitsLeft && spaceRight >= spaceLeft);
  let left = openRight ? anchor.right + gap : anchor.left - menu.width - gap;
  const maxLeft = vw - menu.width - margin;
  left = maxLeft >= margin ? Math.max(margin, Math.min(left, maxLeft)) : margin;

  const maxTop = vh - margin - menu.height;
  const top = Math.max(margin, Math.min(anchor.top, maxTop));
  const pushedUp = top < anchor.top;
  const maxHeight = Math.max(minHeight, Math.min(vh - margin - top, vh - margin * 2));

  return { top, left, placement: pushedUp ? 'above' : 'below', maxHeight };
}

/**
 * Place a context menu at the pointer, the way the system menu does: it opens
 * to the right of and below the point, and FLIPS to the other side of the point
 * when an edge would cut it AND the other side holds it whole. Clamping alone
 * (what the cursor menus did) slid a menu opened near the right edge back under
 * the pointer, so the row you had just right-clicked disappeared behind its own
 * menu.
 *
 * When neither side holds it, it slides by what it is missing and no more. It
 * used to flip anyway and stop at the top margin: a project menu 15 px too tall
 * for the room under the pointer went up to y=8, over the titles and the tabs.
 *
 * A menu larger than the viewport on an axis is pinned to the margin on that
 * axis; its own `max-height` and scroll take care of the rest.
 */
export function placeAtPoint(
  point: { x: number; y: number },
  menu: MenuSize,
  opts: { margin?: number; viewportWidth?: number; viewportHeight?: number } = {},
): { top: number; left: number } {
  const margin = opts.margin ?? 8;
  const vw = opts.viewportWidth ?? (typeof window !== 'undefined' ? window.innerWidth : 0);
  const vh = opts.viewportHeight ?? (typeof window !== 'undefined' ? visibleBottom() : 0);
  const axis = (at: number, size: number, room: number): number => {
    const max = room - size - margin;
    if (at <= max) return Math.max(margin, at);
    if (at - size >= margin && at <= room - margin) return at - size;
    return Math.max(margin, max);
  };
  return { left: axis(point.x, menu.width, vw), top: axis(point.y, menu.height, vh) };
}

/**
 * The left of a menu that stands on a row of the sidebar: the row's own edge.
 * The column's rows sit closer to the window's edge than a menu may, and there
 * the clamp would leave the two a couple of pixels apart.
 */
export function flushLeft(anchor: AnchorRect, menuWidth: number, clamped: number): number {
  const fits = anchor.left >= 0 && anchor.left + menuWidth <= window.innerWidth - POPOVER_MARGIN;
  return fits ? anchor.left : clamped;
}
