import { useRef, useEffect, useCallback } from 'react';
import { equalizeWidths, weightedWidths } from '../components/Layout/gridWidths';
import { MIN_PANE_FRACTION } from '../components/Layout/constants';
import { useRefMirror } from './useRefMirror';
import { holdsEdge } from '../lib/edgeGrip';

interface ResizeCallbacks {
  onHorizontalResize: (rowIdx: number, divIdx: number, newWidths: number[]) => void;
  onVerticalResize: (divIdx: number, newHeights: number[]) => void;
}

/** Given a divider element, return how to apply size changes directly to the DOM. */
interface DOMResolveFn {
  (divider: HTMLElement): {
    apply: (aFraction: number, bFraction: number) => void;
    cleanup?: () => void;
  } | null;
}

interface ResizeOptions {
  resolveHorizontal?: DOMResolveFn;
  resolveVertical?: DOMResolveFn;
}

// Displacement (px) below which a pressed divider is still a "click", not a
// drag. Trackpads jitter 1-2px while pressed; without slop that jitter raises
// the drag overlay, the overlay swallows the mouseup, and the divider's
// double-click → equalize can never fire. Shared with CellSubStack's divider.
export const DRAG_SLOP_PX = 4;

export function useGridResize(
  containerRef: React.RefObject<HTMLElement | null>,
  callbacks: ResizeCallbacks,
  options?: ResizeOptions,
) {
  // useRefMirror is the canonical state→ref bridge: it keeps the latest
  // callbacks/options readable inside the stable window mouse handlers
  // without re-subscribing them on every render.
  const callbacksRef = useRefMirror(callbacks);
  const optionsRef = useRefMirror(options);

  const hResizing = useRef<{
    rowIdx: number;
    divIdx: number;
    startX: number;
    startWidths: number[];
    containerW: number;
    applyDOM: ((l: number, r: number) => void) | null;
    cleanupDOM: (() => void) | null;
  } | null>(null);

  const vResizing = useRef<{
    divIdx: number;
    startY: number;
    startHeights: number[];
    containerH: number;
    applyDOM: ((t: number, b: number) => void) | null;
    cleanupDOM: (() => void) | null;
  } | null>(null);

  // Full-viewport overlay shown ONLY once a real drag is underway (created on
  // first mousemove, never on a bare click — otherwise mouseup would land on
  // the overlay and break the divider's click/double-click → equalize). It sits
  // above DOM iframes (RemoteBrowser, PDF/media preview) so the pointer can't
  // enter them and swallow window mousemove, freezing the drag.
  const dragChrome = useRef<HTMLDivElement | null>(null);

  const startHorizontalResize = useCallback(
    (rowIdx: number, divIdx: number, currentWidths: number[]) => (e: React.PointerEvent<HTMLElement>) => {
      const resolved = optionsRef.current?.resolveHorizontal?.(e.currentTarget as HTMLElement);
      // A lost mouseup (released over another app / window) can leave the
      // opposite axis armed; starting a new drag must own the chrome alone.
      vResizing.current = null;
      hResizing.current = {
        rowIdx,
        divIdx,
        startX: e.clientX,
        startWidths: [...currentWidths],
        // Cache the container width once at drag start — it can't change mid-drag,
        // so re-reading offsetWidth on every mousemove was a needless layout read.
        containerW: containerRef.current?.offsetWidth || 1,
        applyDOM: resolved?.apply ?? null,
        cleanupDOM: resolved?.cleanup ?? null,
      };
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
    },
    [containerRef, optionsRef],
  );

  const startVerticalResize = useCallback(
    (divIdx: number, currentHeights: number[]) => (e: React.PointerEvent<HTMLElement>) => {
      const resolved = optionsRef.current?.resolveVertical?.(e.currentTarget as HTMLElement);
      hResizing.current = null;
      vResizing.current = {
        divIdx,
        startY: e.clientY,
        startHeights: [...currentHeights],
        containerH: containerRef.current?.offsetHeight || 1,
        applyDOM: resolved?.apply ?? null,
        cleanupDOM: resolved?.cleanup ?? null,
      };
      document.body.style.cursor = 'row-resize';
      document.body.style.userSelect = 'none';
    },
    [containerRef, optionsRef],
  );

  // Double-click a divider → reset the whole row/column band to equal sizes
  // (1/n each). Mirrors VS Code "Even Editor Widths" / Allotment's
  // reset-on-double-click. We equalise the ENTIRE row (not just the two panes
  // around the clicked divider) because that's what "make the split even" means
  // to a user. Routed through the same resize callbacks so persistence and
  // re-render behave identically to a drag.
  //
  // `weights` (optional): when a cell hosts more leaf panes than its siblings —
  // e.g. a project window with N internal split columns — the caller passes a
  // per-cell weight so equalize sizes by leaf count (the project cell gets N
  // shares), making every *leaf* pane equal rather than every top-level cell.
  // Omitted / wrong-length → the classic uniform `1/count` split.
  //
  // Pass a THUNK (`() => number[]`) to sample the (non-reactive) weight registry
  // at CLICK time — a plain array is captured at render, so a project that
  // re-splits after the last PanelGrid render would equalize with a stale leaf
  // count (the documented "fresh value on the next equalize click" contract).
  const resolveWeights = (weights?: number[] | (() => number[])) =>
    typeof weights === 'function' ? weights() : weights;
  const equalizeHorizontal = useCallback(
    (rowIdx: number, count: number, weights?: number[] | (() => number[])) => () => {
      if (count <= 1) return;
      const w = resolveWeights(weights);
      const next = w && w.length === count ? weightedWidths(w) : equalizeWidths(count);
      callbacksRef.current.onHorizontalResize(rowIdx, 0, next);
    },
    [callbacksRef],
  );

  const equalizeVertical = useCallback(
    (count: number, weights?: number[] | (() => number[])) => () => {
      if (count <= 1) return;
      const w = resolveWeights(weights);
      const next = w && w.length === count ? weightedWidths(w) : equalizeWidths(count);
      callbacksRef.current.onVerticalResize(0, next);
    },
    [callbacksRef],
  );

  useEffect(() => {
    const MIN = MIN_PANE_FRACTION;
    let rafId = 0;
    // A cancelled pointer has no place of its own: its drag ends where it last was.
    let last: PointerEvent | null = null;
    const onCancel = (e: PointerEvent) => { if (last && holdsEdge(e)) onUp(last); };

    const onMove = (e: PointerEvent) => {
      if (!holdsEdge(e) || (!hResizing.current && !vResizing.current)) return;
      last = e;

      // Lost-mouseup recovery: if the primary button is no longer down (the
      // mouseup landed on another app, a native view, or outside the window),
      // finish the drag now instead of leaving a full-viewport overlay armed.
      if ((e.buttons & 1) === 0) {
        onUp(e);
        return;
      }

      // First real movement of a drag: raise the chrome. The overlay keeps the
      // pointer out of DOM iframes; the 'pane-resize-start' event lets native
      // Electron WebContentsView panes hide themselves for the duration (an
      // OS-level view sits above the DOM, so neither the overlay nor window
      // mousemove can reach past it otherwise — the drag would stick over it).
      if (!dragChrome.current) {
        // Sub-slop jitter while pressed is still a click in progress — raising
        // the overlay here would retarget the mouseup and kill double-click.
        const moved = hResizing.current
          ? Math.abs(e.clientX - hResizing.current.startX)
          : Math.abs(e.clientY - vResizing.current!.startY);
        if (moved <= DRAG_SLOP_PX) return;
        const ov = document.createElement('div');
        const cursor = hResizing.current ? 'col-resize' : 'row-resize';
        ov.style.cssText = `position:fixed;inset:0;z-index:2147483647;cursor:${cursor}`;
        document.body.appendChild(ov);
        dragChrome.current = ov;
        window.dispatchEvent(new Event('topics:pane-resize-start'));
      }

      if (hResizing.current) {
        const h = hResizing.current;
        const delta = (e.clientX - h.startX) / h.containerW;
        const a = h.startWidths[h.divIdx];
        const b = h.startWidths[h.divIdx + 1];
        const sum = a + b;
        // Clamp the divider into [MIN, sum-MIN] so it sticks to the edge instead
        // of freezing in a dead-zone past the limit. The old `if (l>=MIN && r>=MIN)`
        // gate simply skipped out-of-range moves, which froze the divider at the
        // last valid spot and added hysteresis on overshoot-then-return.
        if (sum > 2 * MIN) {
          const l = Math.min(Math.max(a + delta, MIN), sum - MIN);
          const r = sum - l;
          if (h.applyDOM) {
            // DOM-direct: zero React re-renders
            h.applyDOM(l, r);
          } else {
            // Fallback: rAF-throttled React update
            cancelAnimationFrame(rafId);
            rafId = requestAnimationFrame(() => {
              const newW = [...h.startWidths];
              newW[h.divIdx] = l;
              newW[h.divIdx + 1] = r;
              callbacksRef.current.onHorizontalResize(h.rowIdx, h.divIdx, newW);
            });
          }
        }
      }

      if (vResizing.current) {
        const v = vResizing.current;
        const delta = (e.clientY - v.startY) / v.containerH;
        const a = v.startHeights[v.divIdx];
        const b = v.startHeights[v.divIdx + 1];
        const sum = a + b;
        if (sum > 2 * MIN) {
          const t = Math.min(Math.max(a + delta, MIN), sum - MIN);
          const bottom = sum - t;
          if (v.applyDOM) {
            v.applyDOM(t, bottom);
          } else {
            cancelAnimationFrame(rafId);
            rafId = requestAnimationFrame(() => {
              const newH = [...v.startHeights];
              newH[v.divIdx] = t;
              newH[v.divIdx + 1] = bottom;
              callbacksRef.current.onVerticalResize(v.divIdx, newH);
            });
          }
        }
      }
    };

    const onUp = (e: PointerEvent) => {
      if (!holdsEdge(e)) return;
      last = null;
      cancelAnimationFrame(rafId);

      // Restore transitions + sync final values to React state (single re-render)
      if (hResizing.current) {
        const { rowIdx, divIdx, startX, startWidths, containerW, cleanupDOM } = hResizing.current;
        cleanupDOM?.();
        const delta = (e.clientX - startX) / containerW;
        const newW = [...startWidths];
        const a = startWidths[divIdx];
        const b = startWidths[divIdx + 1];
        const sum = a + b;
        if (sum > 2 * MIN) {
          const l = Math.min(Math.max(a + delta, MIN), sum - MIN);
          newW[divIdx] = l;
          newW[divIdx + 1] = sum - l;
        }
        // A bare click (sub-slop movement) leaves widths unchanged — don't
        // emit a no-op resize that re-renders and re-persists. This also keeps
        // a double-click (two clicks → equalize) from firing two phantom
        // writes before the equalize lands.
        if (Math.abs(e.clientX - startX) > DRAG_SLOP_PX) {
          callbacksRef.current.onHorizontalResize(rowIdx, divIdx, newW);
        }
        hResizing.current = null;
      }

      if (vResizing.current) {
        const { divIdx, startY, startHeights, containerH, cleanupDOM } = vResizing.current;
        cleanupDOM?.();
        const delta = (e.clientY - startY) / containerH;
        const newH = [...startHeights];
        const a = startHeights[divIdx];
        const b = startHeights[divIdx + 1];
        const sum = a + b;
        if (sum > 2 * MIN) {
          const t = Math.min(Math.max(a + delta, MIN), sum - MIN);
          newH[divIdx] = t;
          newH[divIdx + 1] = sum - t;
        }
        if (Math.abs(e.clientY - startY) > DRAG_SLOP_PX) {
          callbacksRef.current.onVerticalResize(divIdx, newH);
        }
        vResizing.current = null;
      }

      document.body.style.cursor = '';
      document.body.style.userSelect = '';

      // Tear down the drag chrome and let native browser panes reappear.
      if (dragChrome.current) {
        dragChrome.current.remove();
        dragChrome.current = null;
        window.dispatchEvent(new Event('topics:pane-resize-end'));
      }
    };

    // Cmd-tab / focus loss mid-drag: the mouseup will land in another app, so
    // end the drag without committing (position is unknowable) and balance the
    // resize-start event. The next mousemove's e.buttons check is the fallback
    // for cases where blur doesn't fire (e.g. release over a native view).
    const onBlur = () => {
      cancelAnimationFrame(rafId);
      if (hResizing.current) { hResizing.current.cleanupDOM?.(); hResizing.current = null; }
      if (vResizing.current) { vResizing.current.cleanupDOM?.(); vResizing.current = null; }
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      if (dragChrome.current) {
        dragChrome.current.remove();
        dragChrome.current = null;
        window.dispatchEvent(new Event('topics:pane-resize-end'));
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('blur', onBlur);
    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('blur', onBlur);
      hResizing.current = null;
      vResizing.current = null;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      // Defensive: if the component unmounts mid-drag, drop the overlay AND
      // balance the 'pane-resize-start' already dispatched — listeners
      // (NativeBrowserPlaceholder) count starts vs ends, and an unbalanced
      // start keeps native browser panes hidden for the rest of the session.
      if (dragChrome.current) {
        dragChrome.current.remove();
        dragChrome.current = null;
        window.dispatchEvent(new Event('topics:pane-resize-end'));
      }
    };
  }, [containerRef, callbacksRef]);

  return { startHorizontalResize, startVerticalResize, equalizeHorizontal, equalizeVertical };
}
