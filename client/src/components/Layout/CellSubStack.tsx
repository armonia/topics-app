import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import type { PanelGridCellStack } from '../../types';
import { equalizeWidths } from './gridWidths';
import { MIN_PANE_FRACTION } from './constants';
import { DRAG_SLOP_PX } from '../../hooks/useGridResize';
import { useT } from '../../hooks/useT';
import { holdsEdge, takeEdge } from '../../lib/edgeGrip';
import { EdgeGripMark } from './EdgeGripMark';

/**
 * Vertical stack of items inside a single grid cell. The PRIMARY item is
 * passed as the first child (children[0]); additional items in the stack
 * follow as children[1..N]. The heights array drives the flex-grow ratios
 * of each row in the stack — children get rendered in `[primary, ...items]`
 * order with the matching height per slot.
 *
 * The component owns the in-stack vertical-resize divider behavior and
 * notifies the parent via `onResize(newHeights)` when the user drags.
 *
 * The wrapper and the primary slot are rendered in EVERY case, stack or no
 * stack, and that is what keeps the primary mounted when the cell is split
 * down (SPLITPERF-01). It used to render the primary bare when there was no
 * stack and inside two divs when there was one: the primary changed parent the
 * moment a pane was dropped on the cell's bottom edge, so React rebuilt the
 * whole group above the new pane, tab bar and bodies included, and again when
 * the stack was closed. With no stack the two divs are flex boxes that fill the
 * cell exactly as the bare primary did, and they carry none of the tree
 * attributes: a single-pane cell still publishes no split.
 */
export interface CellSubStackProps {
  stack?: PanelGridCellStack;
  primary: React.ReactNode;
  /**
   * Identity of the primary slot, published as `data-split-leaf` when the cell
   * really hosts a stack. The stack IS a split of that cell along `col`, so
   * without these attributes a top/bottom edge drop changed the layout and
   * left no trace in the tree the DOM publishes (DNDSPLIT-01 asks for every
   * split node to be readable). Absent for hosts that have no key to give:
   * the attributes are then simply not written.
   */
  primaryKey?: string;
  /** Rendered for each item in `stack.items`. Index matches stack.items[i]. */
  renderStackItem: (itemKey: string, idx: number) => React.ReactNode;
  /**
   * Called when the user drags one of the in-cell vertical dividers.
   * `nextHeights` is the new full heights array (length items.length + 1
   * to include the primary slot), summing to 1.
   */
  onResize?: (nextHeights: number[]) => void;
  /** Pass-through for InsertDivider visibility during drag. */
  isDragActive?: boolean;
  /**
   * The ONE slot to show (the phone): the others stay mounted with
   * `display:none`, so their state survives, and the dividers go away.
   * `null`/absent = every slot, the desktop stack.
   */
  soloKey?: string | null;
}

export function CellSubStack({
  stack,
  primary,
  primaryKey,
  renderStackItem,
  onResize,
  isDragActive: _isDragActive,
  soloKey = null,
}: CellSubStackProps) {
  const items = stack?.items ?? [];
  const stacked = items.length > 0;
  const totalSlots = items.length + 1;
  const heights = stacked && stack!.heights.length === totalSlots
    ? stack!.heights
    : Array.from({ length: totalSlots }, () => 1 / totalSlots);
  const solo = stacked && soloKey !== null;
  const slotStyle = (slotKey: string | undefined, weight: number): React.CSSProperties =>
    !solo ? { flex: `${weight} 1 0%` } : slotKey === soloKey ? { flex: '1 1 0%' } : { display: 'none' };

  return (
    <div
      className="flex flex-col flex-1 min-h-0 min-w-0 overflow-hidden"
      // Same contract as SplitTree's own nodes: a stack is a `col` split of the
      // hosting cell, with one slot per pane. It lives INSIDE the cell the tree
      // renders as a leaf, so a reader that stops at `data-split-leaf` sees the
      // coarse shape and one that keeps walking sees the finer one.
      data-split-node={stacked ? 'col' : undefined}
      data-split-arity={stacked ? totalSlots : undefined}
    >
      {/* `relative` so a drop overlay rendered alongside the slot's content
          anchors to the SLOT and not to the whole cell: the centre-merge
          preview has to say WHICH stacked pane a release would join. */}
      <div
        className="relative flex flex-col min-h-0 min-w-0 overflow-hidden"
        style={slotStyle(primaryKey, heights[0])}
        data-split-leaf={stacked ? primaryKey : undefined}
      >
        {primary}
      </div>
      {items.map((itemKey, i) => (
        <Fragment key={itemKey}>
          {!solo && (
            <SubStackResizeDivider
              slotIdx={i}
              heights={heights}
              onResize={onResize}
            />
          )}
          <div
            className="relative flex flex-col min-h-0 min-w-0 overflow-hidden"
            style={slotStyle(itemKey, heights[i + 1])}
            data-split-leaf={itemKey}
          >
            {renderStackItem(itemKey, i)}
          </div>
        </Fragment>
      ))}
    </div>
  );
}

/**
 * Horizontal divider between adjacent slots in a vertical sub-stack. Drag
 * to redistribute heights between the slot above (slotIdx) and below
 * (slotIdx + 1). Other slots' heights are preserved.
 */
interface SubStackResizeDividerProps {
  slotIdx: number;
  heights: number[];
  onResize?: (nextHeights: number[]) => void;
}

function SubStackResizeDivider({ slotIdx, heights, onResize }: SubStackResizeDividerProps) {
  const tr = useT();
  const [active, setActive] = useState(false);
  // Teardown for the in-flight drag, so unmount-mid-drag can finish it.
  const cleanupRef = useRef<(() => void) | null>(null);

  const startDrag = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      if (!onResize) return;
      e.stopPropagation();
      setActive(true);

      // Same drag chrome as useGridResize: a full-viewport overlay keeps the
      // pointer from being swallowed by iframes (terminal/browser panes), and
      // the 'pane-resize-start'/'-end' pair lets native Electron
      // WebContentsView panes hide for the duration. Listeners count starts
      // vs ends, so teardown must be idempotent and ALWAYS balanced — even
      // when the divider unmounts mid-drag. Raised lazily on the first move
      // beyond DRAG_SLOP_PX — raising it on mousedown would retarget the
      // mouseup to the overlay and double-click → equalize could never fire.
      let overlay: HTMLDivElement | null = null;
      const raiseChrome = () => {
        if (overlay) return;
        overlay = document.createElement('div');
        overlay.style.cssText = 'position:fixed;inset:0;z-index:2147483647;cursor:row-resize';
        document.body.appendChild(overlay);
        window.dispatchEvent(new Event('topics:pane-resize-start'));
      };

      // Capture parent height at drag start. The divider's parent container
      // (.flex-col around the whole stack) drives proportional sizing, so
      // the absolute pixel delta during drag must be projected back into a
      // fraction of that container's height to update `heights[]`.
      const dividerEl = e.currentTarget as HTMLElement;
      const containerEl = dividerEl.parentElement;
      const containerHeight = containerEl?.getBoundingClientRect().height ?? 1;
      // DOM-direct resize: the two slots flanking this divider are its previous
      // / next siblings in the stack's flex column. We mutate their flex-grow
      // inline DURING the drag (zero React re-renders — the pane bodies don't
      // reconcile per mousemove) and commit the final heights to React state
      // ONCE on mouseup. Mirrors useGridResize's DOM-direct path so a sub-stack
      // divider drags as smoothly as a top-level one. Transitions are disabled
      // for the drag so the panes track the cursor 1:1 instead of easing behind.
      const aboveEl = dividerEl.previousElementSibling as HTMLElement | null;
      const belowEl = dividerEl.nextElementSibling as HTMLElement | null;
      const prevAboveTransition = aboveEl?.style.transition ?? '';
      const prevBelowTransition = belowEl?.style.transition ?? '';
      if (aboveEl) aboveEl.style.transition = 'none';
      if (belowEl) belowEl.style.transition = 'none';
      const startY = e.clientY;
      const startTop = heights[slotIdx];
      const startBottom = heights[slotIdx + 1];
      const combined = startTop + startBottom;
      const minSlot = MIN_PANE_FRACTION; // shared floor — prevents collapsing a slot to zero
      // Latest heights computed mid-drag; committed to React once on finish.
      let latestHeights: number[] | null = null;

      const onMove = (ev: PointerEvent) => {
        if (!holdsEdge(ev)) return;
        // Lost-mouseup recovery: button no longer down (released over another
        // app / native view) — finish instead of leaving the overlay armed.
        if ((ev.buttons & 1) === 0) { finish(); return; }
        // Sub-slop jitter while pressed is still a click in progress.
        if (!overlay && Math.abs(ev.clientY - startY) <= DRAG_SLOP_PX) return;
        raiseChrome();
        const deltaFrac = (ev.clientY - startY) / containerHeight;
        let nextTop = startTop + deltaFrac;
        let nextBottom = startBottom - deltaFrac;
        if (nextTop < minSlot) {
          nextTop = minSlot;
          nextBottom = combined - minSlot;
        } else if (nextBottom < minSlot) {
          nextBottom = minSlot;
          nextTop = combined - minSlot;
        }
        // Apply directly to the DOM — no setState, no re-render of pane bodies.
        if (aboveEl) aboveEl.style.flex = `${nextTop} 1 0%`;
        if (belowEl) belowEl.style.flex = `${nextBottom} 1 0%`;
        const next = [...heights];
        next[slotIdx] = nextTop;
        next[slotIdx + 1] = nextBottom;
        latestHeights = next;
      };
      let finished = false;
      const finish = (ev?: PointerEvent) => {
        if (finished || (ev && !holdsEdge(ev))) return;
        finished = true;
        cleanupRef.current = null;
        setActive(false);
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', finish);
        window.removeEventListener('pointercancel', finish);
        if (aboveEl) aboveEl.style.transition = prevAboveTransition;
        if (belowEl) belowEl.style.transition = prevBelowTransition;
        if (overlay) {
          overlay.remove();
          overlay = null;
          window.dispatchEvent(new Event('topics:pane-resize-end'));
        }
        // Commit the final heights to React ONCE — and only for a real drag.
        // A bare click leaves latestHeights null (no phantom resize), so the
        // double-click → equalize handler isn't pre-empted.
        if (latestHeights) onResize(latestHeights);
      };
      cleanupRef.current = finish;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', finish);
      window.addEventListener('pointercancel', finish);
    },
    [heights, slotIdx, onResize],
  );

  // Unmount mid-drag (e.g. the stack collapses while dragging): finish the
  // drag so listeners, overlay and the start/end event count stay balanced.
  useEffect(() => () => { cleanupRef.current?.(); }, []);

  // Double-click any in-stack divider → reset every slot to an equal height.
  const handleDoubleClick = useCallback(() => {
    if (!onResize || heights.length <= 1) return;
    onResize(equalizeWidths(heights.length));
  }, [onResize, heights.length]);

  return (
    <div
      data-resize-axis="row"
      className={`h-0.25 flex-shrink-0 cursor-row-resize relative bg-app-border hover:bg-primary transition-colors z-10 ${
        active ? 'bg-primary' : ''
      }`}
      title={tr('names.equalHeights')}
      data-edge-grip={onResize ? 'y' : undefined}
      onPointerDown={onResize ? (e) => takeEdge(e, startDrag) : undefined}
      onMouseDown={onResize ? (e) => { e.preventDefault(); e.stopPropagation(); } : undefined}
      onDoubleClick={handleDoubleClick}
    >
      <div className="absolute inset-x-0 -top-0.75 -bottom-0.75" />
      <EdgeGripMark axis="y" />
    </div>
  );
}
